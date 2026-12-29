# PoE2 Build Profile, Context-First Gate, 24h Freshness & Transition Guide

*   **Author:** SangBinSong
*   **Status:** Draft
*   **Date:** 2026-12-29

--------------------------------------------------------------------------------

## Overview

`poe2-mcp` is a local-only MCP server and advisor skill (`poe2-advisor`) for Path of Exile 2 running on Codex and Antigravity. Today, players who ask gameplay questions directly in chat ("why am I dying?", "is this bow an upgrade?", "should I switch to Spark?") often receive generic or wrong-build advice because the plugin has no structured per-character build profile, does not enforce checking active build context before answering, and has no structured mechanism for evaluating mid-leveling build switches.

This design introduces a dedicated 6th MCP tool (`poe2_build_profile`), a clean `schemaVersion: 2` local state model with `buildProfile` as the single canonical source of build identity, a mandatory Context-First Gate with build discovery when no guide is set, deterministic 24-hour web-guide freshness tracking with failure fallback, and a key-point-logic gated build transition guide.

## The Problem

Actual gameplay sessions exposed four root failures in the v0.2.0 design:

1. **No canonical per-character build identity:** `state.json` stores character slots and optional `guide` URLs, but cannot represent a player's build identity (`buildName`, `mainSkill`, `coreLogic`, `stage`, `notes`) independently of a `https://` URL. Existing fields (`expectedClass`, `expectedAscendancy`, `guide.variant`, `guide.lastConfirmedStage`) are fragmented and require a guide URL before stage tracking works.
2. **Plain-chat questions bypass build context:** Players naturally ask questions in chat without calling setup commands. Because `skills/poe2-advisor/SKILL.md` only triggers on explicit MCP management phrases and does not mandate a fast context read before answering, the host AI answers without knowing the character's active build.
3. **Stale web guides with no freshness signal:** Web build guides (e.g., Mobalytics, Maxroll) change across PoE2 patches and author edits. Re-reading the web on every turn is slow and brittle, while caching indefinitely produces outdated advice. The plugin needs a deterministic 24-hour freshness boundary tracked in MCP and communicated to the user.
4. **No structured path for mid-leveling build transitions:** Players frequently switch builds during leveling (e.g., campaign starter to endgame skill). Without checking whether the target build's core enabling mechanics ("key point logic") actually work from the character's current state—and without separating the active build from an in-progress transition target—advice mixes old and new builds or recommends broken early swaps.

## Goals

*   Store a canonical `buildProfile` and an optional `transitionTarget` per character in local `state.json` (`schemaVersion: 2`), usable both with and without an external `guideUrl`.
*   Expose a dedicated 6th MCP tool (`poe2_build_profile`) with `get_context`, `set`, `mark_checked`, `set_transition`, `commit_transition`, and `cancel_transition`.
*   Enforce a Mandatory Context-First Gate in `skills/poe2-advisor/SKILL.md` (with expanded plain-chat triggers) using a single fast (~1ms, Lua-free) `get_context` call before answering gameplay questions.
*   When a player has no registered build profile, infer initial fields from an existing PoB snapshot when present, or search and recommend 2–3 similar PoE2 builds on the web and persist the chosen build.
*   Track 24-hour freshness deterministically in MCP (`profileUpdatedAt`, `sourceCheckedAt`, `profileStale`, `profileAgeHours`) for `guideUrl`-backed profiles only; notify the user on refresh and fall back to the cached profile with a one-line warning on web-fetch failure.
*   Gate mid-leveling build transitions on target `coreLogic` viability, outputting the exact change scope (passives, gear slots, skills/supports, spirit/attributes) and step-by-step switch order under an explicit `evidenceMode` (`pob_calculated`, `guide_text_only`, or `mixed`).
*   Enforce strict field size limits (`buildName <= 120`, `notes <= 2000`, arrays <= 20 items) so `state.json` and LLM prompts remain bounded.

## Non-Goals

*   Automatic gold respec cost calculation.
*   Performing web scraping or HTTP guide fetches inside the local MCP server (web search and web guide reading stay strictly in the host AI).
*   Backward compatibility or automatic migration from v0.2.0 `schemaVersion: 1` `state.json` files (explicitly waived by author).
*   Fabricating DPS, EHP, or passive respec node counts when no PoB2 snapshot is available.
*   Replacing PoB2 calculation mechanics or changing the existing 5 MCP tools' core calculation responsibilities.

## Open Questions

*   None currently blocking Step 2. Detailed schema field names and `poe2_character` cleanup boundaries will be finalized in Step 3 (Technical Plan).

## Critical User Journeys (CUJs)

### CUJ 1: Plain-Chat Gameplay Question Without Prior Setup

*   **Given**: A player opens a fresh chat and has no `buildProfile` saved for their active character (with or without an imported PoB snapshot).
*   **When**: The player asks in plain chat, "왜 T5 맵에서 자꾸 죽어?" or "이 활 지금 낀 거랑 비교해줘."
*   **Then**: `poe2-advisor` triggers automatically, calls `poe2_build_profile(action="get_context")`, sees `needsProfileSetup: true`, confirms the inferred class/ascendancy/main skill (if a PoB snapshot exists) or asks for the character and build direction, saves the `buildProfile` via `set`, and then answers grounded in that build.

### CUJ 2: Playing Without a Predefined Build Guide (Discovery & Recommendation)

*   **Given**: A player has no external build guide URL and tells the advisor they are playing a specific class/ascendancy/skill without a fixed guide.
*   **When**: The Context-First Gate detects no `buildProfile` and the player indicates they have no guide.
*   **Then**: The host AI searches the web for 2–3 similar PoE2 builds matching the player's class, ascendancy, level, and main skill, presents concise comparisons, and saves the player's chosen build as `buildProfile` (`sourceKind: "web_recommended"` or `"self_made"`).

### CUJ 3: 24-Hour Web Guide Freshness Refresh & Failure Fallback

*   **Given**: A character has a `guideUrl`-backed `buildProfile` whose `sourceCheckedAt` is more than 24 hours old.
*   **When**: The player asks a build question and `get_context` returns `profileStale: true`.
*   **Then**:
    *   If web verification succeeds and the guide changed, the host AI calls `poe2_build_profile(action="set")` and notifies the user of what changed.
    *   If web verification succeeds with no changes, the host AI calls `poe2_build_profile(action="mark_checked")` and notifies the user in one line that the guide is confirmed up to date.
    *   If web verification fails (e.g., Cloudflare block or offline), the host AI records `lastCheckError` via `mark_checked`, proceeds using the cached profile, and shows a one-line warning with the cached age.

### CUJ 4: Key-Point-Logic Gated Mid-Leveling Build Transition

*   **Given**: A player is leveling with Build A (`buildProfile`) and asks to switch to Build B.
*   **When**: The player requests a build switch evaluation.
*   **Then**: The advisor saves Build B via `poe2_build_profile(action="set_transition")`, evaluates Build B's `coreLogic` against the current character (numerically if a PoB snapshot exists, or as a self-check checklist with zero fabricated numbers if `guide_text_only`), issues a clear verdict (`Go` / `Hold` / `Conditional`), lists the change scope and step-by-step transition order, and promotes Build B via `commit_transition` once the player completes the switch (or clears it via `cancel_transition`).

--------------------------------------------------------------------------------

## Technical Plan (Architecture)

### Component Boundaries & Data Flow

The host AI (Codex or Antigravity) owns all web access (web guide reading, build discovery search, 24-hour freshness checks) and conversational gating. The local MCP server (`poe2-mcp`) remains strictly local-only and deterministic: it owns `state.json` persistence, 24-hour staleness math, lightweight XML-only snapshot inference, and atomic transition lifecycle state changes.

```mermaid
flowchart TD
    User["Player (Plain Chat)"] --> Skill["poe2-advisor Skill<br/>(Expanded Triggers + Context-First Gate)"]
    Skill -->|"1. First call (no Lua)"| BP["poe2_build_profile<br/>(action=get_context)"]
    BP --> Store["LocalStateStore<br/>(state.json schemaVersion: 2)"]
    BP -.->|"XML-only inference"| Snap["Active Snapshot XML<br/>(parseAndValidatePobXml)"]
    Skill -->|"2a. needsProfileSetup & no guide"| WebSearch["Host AI Web Search<br/>(Recommend 2-3 builds)"]
    Skill -->|"2b. profileStale=true"| WebRead["Host AI Web Read<br/>(Check guideUrl)"]
    WebSearch --> Set["poe2_build_profile<br/>(action=set)"]
    WebRead -->|"Changed"| Set
    WebRead -->|"Unchanged / Failed"| Check["poe2_build_profile<br/>(action=mark_checked)"]
    Set --> Store
    Check --> Store
    Skill -->|"3. Transition request"| Trans["set_transition / commit_transition / cancel_transition"]
    Trans --> Store
    Skill -->|"4. Deep math (optional)"| Sim["poe2_get_build_summary / poe2_simulate_change"]
```

### Canonical State Model (`schemaVersion: 2`)

Because v0.2.0 backward compatibility is explicitly waived, `state.json` moves cleanly to `schemaVersion: 2` with `buildProfile` as the single canonical source of build metadata. Redundant dual-sync between `guide` and `buildProfile` is removed:

```ts
export type BuildSourceKind =
  | "web_guide"
  | "pob_guide"
  | "self_made"
  | "web_recommended";

export interface BuildCoreLogic {
  summary: string;                  // max 2000 chars: key enabling mechanic
  minLevel?: number;                // 1..100
  requiredAscendancy?: string;      // max 64 chars
  requiredSkills?: string[];        // max 20 items
  requiredKeystones?: string[];     // max 20 items
  requiredUniques?: string[];       // max 20 items
  minSpirit?: number;               // >= 0
  minAttributes?: {
    str?: number;
    dex?: number;
    int?: number;
  };
}

export interface BuildProfile {
  buildName: string;                // max 120 chars
  sourceKind: BuildSourceKind;
  class: string;                    // max 64 chars
  ascendancy?: string;              // max 64 chars
  mainSkill: string;                // max 120 chars
  coreLogic: BuildCoreLogic;
  guideUrl?: string;                // validated https:// URL when present
  guideVariant?: string;            // max 120 chars
  stage?: string;                   // max 120 chars (canonical, replaces guide.lastConfirmedStage)
  gamePatch?: string;               // max 32 chars
  notes?: string;                   // max 2000 chars
  profileUpdatedAt: string;         // ISO-8601: last content mutation
  sourceCheckedAt?: string;         // ISO-8601: last successful web check (set only when guideUrl exists)
  lastCheckAttemptAt?: string;      // ISO-8601: last web check attempt (success or failure)
  lastCheckError?: string;          // max 240 chars: sanitized error code/message on failed check
}

export interface TransitionTarget {
  target: BuildProfile;
  setAt: string;                    // ISO-8601
  status: "evaluating" | "in_progress";
  targetGuideSnapshotHash?: string; // optional PoB2 guide snapshot for numeric comparison
}
```

On `CharacterRecord`:
*   Add `buildProfile?: BuildProfile` and `transitionTarget?: TransitionTarget`.
*   Keep `expectedClass?`, `expectedAscendancy?` strictly as optional PoB import validation guards (not build identity).
*   Keep `guide?: GuideRef` strictly for attached PoB2 guide snapshot metadata (`url`, `kind`, `snapshotHash`, `attachedAt`); `stage` and `variant` live canonically on `buildProfile`.

### New MCP Tool: `poe2_build_profile` (6th Tool)

| Action | Required / Optional Inputs | Behavior & Lock | Output |
| --- | --- | --- | --- |
| `get_context` | `characterId?` | Read-only (no `state.lock`, no Lua worker). Computes staleness & XML-only inference from `activeSnapshot` if present. | `{ activeCharacterId, characterLabel, buildProfile, transitionTarget, hasSnapshot, inferredFromSnapshot?, needsProfileSetup, profileStale, profileAgeHours, hasTransitionTarget, evidenceMode }` |
| `set` | `characterId?`, `profile` (`BuildProfile` input without server-managed timestamps) | Under `withStateLock`: validates HTTPS `guideUrl` and length bounds, sets `profileUpdatedAt = now`, sets `sourceCheckedAt = now` when `guideUrl` is provided, clears `lastCheckError`. | `{ characterId, buildProfile }` |
| `mark_checked` | `characterId?`, `status: "up_to_date" \| "failed"`, `error?` | Under `withStateLock`: requires existing `buildProfile` with `guideUrl`. On `"up_to_date"`, sets `sourceCheckedAt = now`, `lastCheckAttemptAt = now`, clears `lastCheckError`. On `"failed"`, sets `lastCheckAttemptAt = now`, stores sanitized `lastCheckError`. | `{ characterId, buildProfile, profileStale: false \| true }` |
| `set_transition` | `characterId?`, `target` (`BuildProfile` input), `status?` (`"evaluating" \| "in_progress"`), `targetGuideSnapshotHash?` | Under `withStateLock`: validates bounds and saves `char.transitionTarget`. | `{ characterId, transitionTarget }` |
| `commit_transition` | `characterId?` | Under `withStateLock`: atomically promotes `char.transitionTarget.target` to `char.buildProfile` (updating `profileUpdatedAt`), deletes `char.transitionTarget`. Fails with `ERR_INVALID_INPUT` if no `transitionTarget` exists. | `{ characterId, buildProfile, transitionCleared: true }` |
| `cancel_transition` | `characterId?` | Under `withStateLock`: deletes `char.transitionTarget`. | `{ characterId, transitionCleared: true }` |

### Deterministic 24-Hour Freshness & Evidence Mode Rules

*   **Constant:** `PROFILE_TTL_MS = 24 * 60 * 60 * 1000`.
*   **`profileStale` calculation (server-side in `get_context`):**
    *   If `!buildProfile` or `!buildProfile.guideUrl` → `profileStale = false`, `profileAgeHours = null`.
    *   Else if `!buildProfile.sourceCheckedAt` → `profileStale = true`.
    *   Else compute `ageMs = Date.now() - Date.parse(buildProfile.sourceCheckedAt)`; `profileAgeHours = Math.round((ageMs / 3_600_000) * 10) / 10`; `profileStale = ageMs >= PROFILE_TTL_MS`.
*   **Failure anti-loop:** When `mark_checked(status="failed")` was recorded within the last 1 hour (`lastCheckAttemptAt`), `get_context` still reports `profileStale = true` honestly, and includes `checkRecentlyFailed: true` so the host AI skips immediate retry and answers with the cached profile + a one-line warning.
*   **`evidenceMode` derivation:**
    *   `"pob_calculated"`: active character has `activeSnapshot` (and for transition checks, `transitionTarget` also has `targetGuideSnapshotHash` if evaluating target numbers).
    *   `"mixed"`: active character has `activeSnapshot`, target build is web-guide text only.
    *   `"guide_text_only"`: no `activeSnapshot` exists. Host AI must not fabricate DPS, EHP, or respec counts.

### Lightweight Snapshot Inference & Drift Detection

*   **`inferredFromSnapshot` (in `get_context`):** If `char.activeSnapshot` exists, read the local XML file and run `parseAndValidatePobXml(xml)` (pure Node.js, ~1ms, no Lua worker). Return `{ class, ascendancy, level, mainSkill }`. This allows one-sentence confirmation when a player imported a PoB code directly before setting a `buildProfile`.
*   **`profileDriftWarning` (in `poe2_import_pob`):** When committing or confirming a character snapshot, compare the parsed snapshot's `ascendancy` and main skill (`skills.find(s => s.isMainSkill)?.activeGem`) against `char.buildProfile`. If either diverges, attach `profileDriftWarning` to `ImportPobResult` so the advisor asks whether the player switched builds or wants to update `buildProfile`.

### `poe2-advisor` Skill Changes

1.  **Expanded Frontmatter `description`:** Explicitly include general PoE2 gameplay, dying/survival, item comparison, skill/support, leveling, and build-switch/respec questions so the skill loads even in plain chat.
2.  **Section 1 — Mandatory Context-First Gate:** Before answering any gameplay question, call `poe2_build_profile(action="get_context")` and prefix the reply with a compact 1-line context badge (`[Character | Lv.XX Ascendancy | Build Name | Guide Status]`).
3.  **No-Build Discovery Flow:** If `needsProfileSetup === true`, confirm `inferredFromSnapshot` when present; otherwise ask once for character/build. If the player has no guide, search the web for 2–3 matching PoE2 builds, compare concisely, and save the chosen build via `poe2_build_profile(action="set")`.
4.  **24-Hour Freshness Protocol:** When `profileStale === true` and `!checkRecentlyFailed`, re-check `guideUrl` in the host AI. Call `set` if changed (summarize changes), `mark_checked(status="up_to_date")` if unchanged (1-line confirmation), or `mark_checked(status="failed", error=...)` on error (proceed with cached profile + 1-line warning).
5.  **Key-Point-Logic Gated Transition Protocol:** Render (1) Verdict (`Go` / `Hold` / `Conditional`), (2) `coreLogic` gate table (`pob_calculated` vs self-check checklist for `guide_text_only`), (3) Change scope & step-by-step order (passives → required gear/uniques → skills/supports/spirit), and (4) prompt for `commit_transition` / `cancel_transition` when finished.

## Alternatives Considered

### Alternative A: Overloading `poe2_character` Instead of Adding `poe2_build_profile`

*   **Pros**: Keeps the MCP tool count at 5 tools.
*   **Cons**: `poe2_character` already exposes 9 actions and 11 optional parameters. Adding 6 profile/transition actions and nested `coreLogic` fields increases Zod schema ambiguity and makes LLM tool-call argument errors more likely.
*   **Reason for Rejection**: Rejected by author: separating build profile and transition lifecycle into a dedicated 6th tool (`poe2_build_profile`) keeps both schemas smaller and gives `SKILL.md` a single explicit first-call target for the Context-First Gate.

### Alternative B: Free-Text `coreLogic: string` Only

*   **Pros**: Minimal schema and easiest initial write path.
*   **Cons**: Forces the host AI to re-parse free-form prose on every transition request, producing inconsistent viability verdicts and making automated checks against PoB snapshots unreliable.
*   **Reason for Rejection**: Rejected by review: a lightweight hybrid `BuildCoreLogic` structure (`summary` plus optional typed thresholds such as `minLevel`, `requiredAscendancy`, `requiredSkills`, `requiredKeystones`, `requiredUniques`, `minSpirit`, and `minAttributes`) keeps prose flexibility while enabling deterministic verification.

### Alternative C: Keeping `schemaVersion: 1` With Bidirectional Dual-Sync

*   **Pros**: Preserves backward compatibility with v0.2.0 `state.json` files shared across Codex and Antigravity.
*   **Cons**: Requires ongoing bidirectional synchronization between `char.guide` (`variant`, `lastConfirmedStage`) and `char.buildProfile` on every write, leaving room for split-brain drift.
*   **Reason for Rejection**: Rejected by author: backward compatibility with v0.2.0 `state.json` is not required, so a clean cut to `schemaVersion: 2` with `buildProfile` as the single canonical source of build metadata removes unnecessary sync complexity.

### Alternative D: Fetching Web Guides Inside the Local MCP Server

*   **Pros**: Could run background or automatic HTTP refreshes inside MCP without host AI participation.
*   **Cons**: Fails on JS-rendered guide sites (e.g., Mobalytics) and Cloudflare challenges, violates the local-only MCP boundary, and would introduce scraping/timeout maintenance inside the Node.js server.
*   **Reason for Rejection**: Rejected by design boundary: web reading and search remain in the host AI, while MCP stays local-only and tracks freshness timestamps deterministically.

### Alternative E: Automatic Gold Respec Cost Calculation

*   **Pros**: Could display estimated in-game gold cost when evaluating mid-leveling build switches.
*   **Cons**: Depends on patch-sensitive PoE2 gold scaling tables not exposed by `HeadlessWrapper.lua`, risking inaccurate numbers.
*   **Reason for Rejection**: Rejected by author: explicitly excluded as a Non-Goal.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Security & Privacy:** `poe2_build_profile` remains 100% local-only (`state.json`), enforces `https://` validation on `guideUrl` via existing `validateGuideUrl`, and never accepts or stores passwords, `POESESSID`, or OAuth tokens. Web-fetch failures still obey strict non-bypass rules for Cloudflare/CAPTCHA/login walls.
*   **Performance & Latency:** `poe2_build_profile(action="get_context")` never spawns the PowerShell/Lua worker and executes in single-digit milliseconds so the Context-First Gate stays practical on every chat turn. Field length caps (`buildName <= 120`, `notes <= 2000`, arrays `<= 20`) bound both disk and prompt token usage.
*   **Rollout & Compatibility:** `state.json` cleanly increments to `schemaVersion: 2`. Existing v0.2.0 `schemaVersion: 1` files are rejected with `ERR_UNSUPPORTED_STATE_VERSION` (backward compatibility explicitly waived by author). Both Antigravity and Codex plugin docs/README reflect the 6-tool MCP surface.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Target Files to Create/Modify

#### 1. [`src/types.ts`](../../../orca/workspaces/poe2-mcp/src/types.ts) (Modify)

*   **Type / Scope**: TypeScript Shared Contracts.
*   **Proposed Changes**:
    *   Add `BuildSourceKind`, `BuildCoreLogic`, `BuildProfile`, `TransitionTarget`, and `BuildContextResult` interfaces matching the schema in Technical Plan.
    *   Add `buildProfile?: BuildProfile` and `transitionTarget?: TransitionTarget` to `CharacterRecord`.
    *   Change `StateFile.schemaVersion` literal from `1` to `2`.
    *   Add optional `profileDriftWarning?: string` to `ImportPobResult`.
    *   Keep `GuideRef.snapshotHash`, `url`, `kind`, `attachedAt` for PoB2 guide snapshots; deprecate/remove reliance on `GuideRef.lastConfirmedStage` and `GuideRef.variant` in favor of `BuildProfile.stage` and `BuildProfile.guideVariant`.
    *   Export `PROFILE_TTL_MS = 24 * 60 * 60 * 1000` and `PROFILE_RETRY_COOLDOWN_MS = 60 * 60 * 1000` constants (or define in `src/state-store.ts` and re-export as needed).

#### 2. [`src/state-store.ts`](../../../orca/workspaces/poe2-mcp/src/state-store.ts) (Modify)

*   **Type / Scope**: Local Persistence Layer (`state.json` `schemaVersion: 2`).
*   **Proposed Changes**:
    *   Update `loadState()` default empty state and version guard to `schemaVersion: 2` (throwing `ERR_UNSUPPORTED_STATE_VERSION` for any other version, including `1`).
    *   Add length/bounds validation helper `validateBuildProfileInput(...)` enforcing `buildName <= 120`, `class/ascendancy <= 64`, `mainSkill/guideVariant/stage <= 120`, `gamePatch <= 32`, `notes/coreLogic.summary <= 2000`, `lastCheckError <= 240`, array lengths `<= 20`, and HTTPS validation for `guideUrl` via `validateGuideUrl`.
    *   Add `setBuildProfile(characterId, input)`: writes `buildProfile` under `withStateLock`, sets `profileUpdatedAt = now`, sets `sourceCheckedAt = now` only when `guideUrl` is present, clears `lastCheckError` and `lastCheckAttemptAt`.
    *   Add `markBuildProfileChecked(characterId, status: "up_to_date" | "failed", error?)`: requires existing `buildProfile` with `guideUrl`; updates `lastCheckAttemptAt = now`, updates `sourceCheckedAt = now` and clears `lastCheckError` on `"up_to_date"`, or records sanitized `lastCheckError` on `"failed"`.
    *   Add `setTransitionTarget(characterId, target, status, targetGuideSnapshotHash?)`, `commitTransition(characterId)` (atomic promotion to `buildProfile` + deletion of `transitionTarget`), and `cancelTransition(characterId)`.
    *   Remove `setGuideStage` requirement on `char.guide` (or update `setGuideStage` to update `char.buildProfile.stage` if `buildProfile` exists, or reject with guidance pointing to `poe2_build_profile(action="set")`).
    *   Add pure helper `computeBuildContext(char, inferredFromSnapshot?, nowMs?)` returning `needsProfileSetup`, `profileStale`, `profileAgeHours`, `checkRecentlyFailed`, `hasTransitionTarget`, and `evidenceMode`.

#### 3. [`src/server.ts`](../../../orca/workspaces/poe2-mcp/src/server.ts) (Modify)

*   **Type / Scope**: MCP Stdio Server Tool Surface (5 tools → 6 tools).
*   **Proposed Changes**:
    *   Register new tool `poe2_build_profile` with Zod schema for `action: z.enum(["get_context", "set", "mark_checked", "set_transition", "commit_transition", "cancel_transition"])`, `characterId?`, `profile?`, `target?`, `status?`, `error?`, `targetGuideSnapshotHash?`.
    *   Implement `get_context` without `withStateLock` and without spawning the Lua worker: read `state.json`, read `char.activeSnapshot` XML if present, call `parseAndValidatePobXml(xml)` for `inferredFromSnapshot` (`class`, `ascendancy`, `level`, `mainSkill`), and return `computeBuildContext(...)`.
    *   In `poe2_import_pob`, when promoting or committing a character snapshot (`confirmHash` or direct commit), compare parsed `ascendancy` and main skill (`skills.find(s => s.isMainSkill)?.activeGem`) against `char.buildProfile`; attach `profileDriftWarning` when either differs.
    *   Keep existing 5 tools (`poe2_character`, `poe2_engine`, `poe2_import_pob`, `poe2_get_build_summary`, `poe2_simulate_change`) operational; update `poe2_character(action="set_guide_stage")` description or delegate cleanly to canonical `buildProfile.stage`.

#### 4. [`skills/poe2-advisor/SKILL.md`](../../../orca/workspaces/poe2-mcp/skills/poe2-advisor/SKILL.md) (Modify)

*   **Type / Scope**: Host AI Advisor Skill Instructions.
*   **Proposed Changes**:
    *   Expand YAML frontmatter `description` to match general PoE2 gameplay, survival/dying, item comparison, skill/support, leveling, and build-switch/respec questions.
    *   Add Section 1: **Mandatory Context-First Gate** — always call `poe2_build_profile(action="get_context")` before answering gameplay questions and start the response with a 1-line context badge (`[Character | Lv.XX Ascendancy | Build Name | Guide Status]`).
    *   Add **No-Build Discovery Flow** — confirm `inferredFromSnapshot` when present; if no guide exists, run web search to recommend 2–3 matching PoE2 builds and save the chosen one via `poe2_build_profile(action="set")`.
    *   Add **24-Hour Freshness Protocol** — when `profileStale && !checkRecentlyFailed`, re-check `guideUrl`; call `set` on changes, `mark_checked(status="up_to_date")` when unchanged, or `mark_checked(status="failed")` on error (proceed with cached profile + 1-line warning). Keep Cloudflare/CAPTCHA non-bypass rules.
    *   Add **Key-Point-Logic Gated Transition Protocol** — verdict (`Go` / `Hold` / `Conditional`), `coreLogic` gate table (`pob_calculated` vs `guide_text_only` self-check checklist with zero fabricated numbers), change scope and step-by-step switch order, and `commit_transition` / `cancel_transition` handoff. Explicitly state that automatic gold respec cost calculation is out of scope.

#### 5. [`README.md`](../../../orca/workspaces/poe2-mcp/README.md) (Modify)

*   **Type / Scope**: Project Documentation.
*   **Proposed Changes**:
    *   Update `5-Tool MCP Surface` section header to `6-Tool MCP Surface` and add the `poe2_build_profile` row.
    *   Document the `schemaVersion: 2` `state.json` change and the 24-hour web-guide freshness workflow briefly in EN/KO.

#### 6. [`tests/state-store.test.ts`](../../../orca/workspaces/poe2-mcp/tests/state-store.test.ts) (Modify)

*   **Type / Scope**: Unit Tests (`LocalStateStore`).
*   **Proposed Changes**:
    *   Update existing fixtures/assertions for `schemaVersion: 2` and add test verifying `schemaVersion: 1` is rejected with `ERR_UNSUPPORTED_STATE_VERSION`.
    *   Add tests for `setBuildProfile`, field length bounds validation, HTTPS `guideUrl` rejection, and `markBuildProfileChecked` (`up_to_date` clears `lastCheckError` and resets `sourceCheckedAt`; `failed` preserves `profileStale` and sets `checkRecentlyFailed` within 1h).
    *   Add tests for 24h TTL boundary (23h59m fresh vs 24h00m stale; no `guideUrl` always `profileStale: false`).
    *   Add tests for `setTransitionTarget`, atomic `commitTransition` (promotes target and clears `transitionTarget`), and `cancelTransition`.

#### 7. [`tests/mcp-e2e.test.ts`](../../../orca/workspaces/poe2-mcp/tests/mcp-e2e.test.ts) (Modify)

*   **Type / Scope**: Live Stdio JSON-RPC E2E Tests.
*   **Proposed Changes**:
    *   Update tool-list assertion from 5 tools to 6 tools (including `poe2_build_profile`).
    *   Add E2E journey tests covering:
        *   `get_context` with no profile and no snapshot (`needsProfileSetup: true`, `evidenceMode: "guide_text_only"`).
        *   `get_context` with imported PoB snapshot and no profile (`inferredFromSnapshot` populated, `evidenceMode: "pob_calculated"`).
        *   `set` → `get_context` (fresh, `profileStale: false`) → `mark_checked(status="failed")` (`lastCheckError` recorded, `checkRecentlyFailed: true`).
        *   `set_transition` → `get_context` (`hasTransitionTarget: true`, `evidenceMode: "mixed"`) → `commit_transition` → verify promotion and cleared `transitionTarget`.
        *   `poe2_import_pob` returning `profileDriftWarning` when `ascendancy` or `mainSkill` differs from `buildProfile`.

### Verification Plan

*   **Compilation/Build**: `npm run build` (`tsc`, 0 errors).
*   **Unit & E2E Tests**: `npm test` (`node --test dist/tests/*.test.js`). All unit and live stdio E2E suites must pass (only the Windows-only real-engine smoke test may skip on macOS).
*   **Manual Skill Check**: Verify `skills/poe2-advisor/SKILL.md` frontmatter triggers cleanly and Section 1 mandates `poe2_build_profile(action="get_context")` before answering plain-chat questions.

--------------------------------------------------------------------------------

*Drafted with EGM*
