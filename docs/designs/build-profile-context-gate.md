# PoE2 Build Profile, Context-First Gate, 24h Freshness & Transition Guide

* **Author:** SangBinSong
* **Date:** 2026-12-29

## Overview

Players using `poe2-mcp` typically ask build, gear, skill, or survival questions directly in plain chat without running explicit registration commands first. Although `state.json` already stores character slots and optional `guide` URLs, the plugin lacks a structured per-character build profile, does not enforce checking that profile before answering, and has no structured path for switching builds mid-leveling. As a result, the advisor can answer from generic assumptions or the wrong build.

This feature adds four connected capabilities while keeping `poe2-mcp` local-only:
1. **Per-Character Structured Build Profile & Transition Target** stored locally in `state.json` (clean canonical model, `schemaVersion: 2`, no v0.2.0 backward compatibility required) without requiring a `guideUrl`.
2. **Mandatory Context-First Gate & No-Build Discovery Flow** so plain-chat questions check the active character and build profile first via a dedicated `poe2_build_profile` tool, infer details from an existing PoB snapshot when available, or search and recommend similar PoE2 builds when the player has no predefined guide.
3. **24-Hour Web Guide Freshness** tracked deterministically by MCP (`profileUpdatedAt` and `sourceCheckedAt`) and refreshed by the host AI when stale, with explicit user notification and cached fallback on fetch failure.
4. **Key-Point-Logic Gated Build Transition Guide** that checks whether a target build's core enabling mechanics are actually usable from the character's current state before laying out the change scope and step-by-step switch order.

## Analysis

Multi-lens review (`egm-design`, `egm-codebase-details`, `egm-zoom-out`, `egm-comprehension`, `egm-implementation-readiness`, `egm-structural`, `egm-inventive-catalyst`) surfaced the following codebase-grounded risks, contradictions, and resolutions:

### Key Grounded Risks & Blockers

1. **Split-Brain Between Existing `guide`/`expectedClass` and New `buildProfile`**
   - `src/types.ts` already defines `expectedClass`, `expectedAscendancy`, and `guide?: GuideRef` (`url`, `variant`, `lastConfirmedStage`, `snapshotHash`), updated by `setGuide()` and `setGuideStage()` in `src/state-store.ts`.
   - Duplicating `class`, `ascendancy`, `guideUrl`, `guideVariant`, and `stage` in `buildProfile` without a single source of truth causes drift. Also, `setGuideStage()` currently throws `ERR_NO_SNAPSHOT` when `!char.guide`, blocking stage updates for builds without a guide URL.
   - **Resolution (Author Decision):** Backward compatibility with v0.2.0 `state.json` is not required. Adopt `buildProfile` as the single canonical source of build metadata (bumping `state.json` to `schemaVersion: 2` and removing redundant dual-sync complexity where appropriate), while keeping `char.guide` strictly for attached URL/PoB snapshot references if still needed.

2. **`schemaVersion` Clean Cut (`v1` → `v2`)**
   - `LocalStateStore.loadState()` in `src/state-store.ts` currently throws `ERR_UNSUPPORTED_STATE_VERSION` if `schemaVersion !== 1`.
   - Because the author explicitly confirmed no backward compatibility with v0.2.0 is needed, bumping to `schemaVersion: 2` is permitted and avoids legacy optional-field drift.
   - **Resolution (Author Decision):** Move cleanly to `schemaVersion: 2` with `buildProfile` as the canonical build identity and no legacy migration layer required.

3. **Skill Frontmatter Trigger Gap Defeating the Context-First Gate**
   - `skills/poe2-advisor/SKILL.md` currently triggers mainly on explicit MCP operations ("register or refresh...", "attach a guide...", "simulate..."). Plain-chat gameplay questions ("why do I keep dying?", "is this bow an upgrade?", "should I swap to Spark?") may never load the skill.
   - **Resolution:** Expand the `SKILL.md` frontmatter `description` to explicitly match general PoE2 build, gear, skill, survival, leveling, and build-switch questions, and place the Mandatory Context-First Gate at Section 1.

4. **`transitionTarget` Lifecycle Leakage**
   - Without explicit `set_transition` → `commit_transition` / `cancel_transition` state transitions, completed build switches leave stale target data active and mix advice between old and new builds.
   - **Resolution:** Provide atomic `commit_transition` (promotes `transitionTarget` to `buildProfile` and clears `transitionTarget` under `withStateLock`) and `cancel_transition`.

5. **24-Hour Freshness Edge Cases (Self-Made Builds & Web Refresh Failures)**
   - Treating builds without a `guideUrl` as stale after 24 hours creates pointless warnings. Retrying a Cloudflare-blocked or offline guide URL on every turn degrades chat responsiveness.
   - **Resolution:** Apply the 24-hour TTL only when `guideUrl` is set. Separate `profileUpdatedAt` (content changed) from `sourceCheckedAt` (web verified, even if unchanged), and record `lastCheckError`/`lastCheckAttemptAt` so failed checks fall back to the cached profile with a one-line staleness disclosure instead of looping.

6. **LLM Date Arithmetic & Gate Latency**
   - Requiring multiple tool calls or launching the PoB2 Lua worker just to check context adds latency and encourages the model to skip the gate. Asking the LLM to compute 24-hour ISO-8601 diffs is error-prone.
   - **Resolution:** Expose a single ~1ms read action (`get_context`) that reads `state.json` (plus lightweight XML-only inference from `activeSnapshot` without Lua) and returns deterministic derived flags: `needsProfileSetup`, `profileStale`, `profileAgeHours`, `hasTransitionTarget`, `inferredFromSnapshot`, and `evidenceMode`.

### Contradictions & Inventive Resolutions

| Contradiction | Resolution |
| --- | --- |
| Frictionless plain-chat UX vs. mandatory Context-First Gate | Single-call `get_context` + XML-only `inferredFromSnapshot` (`class`, `ascendancy`, `level`, `mainSkill`) so characters with an imported PoB need only a 1-sentence confirmation; characters without a snapshot ask one targeted question or search/recommend similar web builds. |
| Precise Key-Point-Logic gating vs. web-guide-only players (no PoB) | Dual-mode gate matrix using a lightweight hybrid `coreLogic` struct (`summary`, `minLevel?`, `requiredAscendancy?`, `requiredSkills?`, `requiredKeystones?`, `requiredUniques?`, `minSpirit?`, `minAttributes?`). With a PoB snapshot, verify numerically (`VERIFIED PASS / BLOCKED`); without one, present the same fields as a self-check checklist with `evidenceMode: "guide_text_only"` and zero fabricated DPS/EHP numbers. |
| 24h freshness vs. self-made builds & blocked sites | Origin-scoped TTL (`sourceKind: "web_guide" | "pob_guide" | "self_made" | "web_recommended"`). Apply 24h TTL only to `guideUrl`-backed profiles; for self-made builds, detect drift automatically during `poe2_import_pob` (`profileDriftWarning`) when `ascendancy` or `mainSkill` diverges from `buildProfile`. |
| Keeping MCP tool count small vs. `poe2_character` schema bloat | `poe2_character` already has 9 actions and 11 parameters. Separate build profile and transition lifecycle into a focused `poe2_build_profile` tool (6 cohesive actions) instead of overloading `poe2_character`. |

## Goals vs. Non-Goals

* **In-Scope Goals:**
  * Store structured per-character `buildProfile` and optional `transitionTarget` in `state.json` using a clean `schemaVersion: 2` canonical model.
  * Add a dedicated 6th MCP tool (`poe2_build_profile`) with `get_context`, `set`, `mark_checked`, `set_transition`, `commit_transition`, and `cancel_transition`.
  * Enforce a Mandatory Context-First Gate via `SKILL.md` (with expanded plain-chat triggers) and the fast `get_context` MCP action before answering gameplay questions.
  * Support build discovery (web search & recommendation of 2-3 similar PoE2 builds) when a player has no predefined guide.
  * Track 24-hour web-guide freshness deterministically in MCP (`sourceCheckedAt`, `profileUpdatedAt`, `profileStale`, `lastCheckError`) for `guideUrl`-backed profiles only, falling back to cached profile with a 1-line warning on fetch failure.
  * Gate mid-leveling build switches on target `coreLogic` viability (hybrid `BuildCoreLogic` struct with dual-mode `pob_calculated` vs `guide_text_only` verification), then output change scope (passives, gear slots, skills/supports, spirit/attributes) and step-by-step transition order.
  * Enforce field length bounds (`buildName <= 120`, `notes <= 2000`, arrays <= 20 items) to prevent state and prompt bloat.
* **Out-of-Scope Non-Goals:**
  * Automatic gold respec cost calculation.
  * Moving web scraping or HTTP guide fetching into the local MCP server (web reads remain strictly in the host AI).
  * Fabricating DPS, EHP, or passive respec counts when no PoB2 snapshot is available.
  * Backward compatibility or automatic migration from v0.2.0 `schemaVersion: 1` `state.json` files (explicitly waived by author).

## Alternatives Weighed

1. **Adding profile/transition actions to `poe2_character` vs. adding a dedicated `poe2_build_profile` tool**
   - *Overloading `poe2_character` (rejected):* `poe2_character` already carries 9 actions and 11 optional parameters; adding 6 more actions and nested `coreLogic` fields increases Zod schema ambiguity and LLM argument errors.
   - *Dedicated `poe2_build_profile` tool (selected by author):* Cleanly groups `get_context`, `set`, `mark_checked`, `set_transition`, `commit_transition`, and `cancel_transition`.
2. **Free-text `coreLogic: string` vs. hybrid structured `BuildCoreLogic`**
   - *Free-text only (rejected by review):* Forces the LLM to re-parse prose on every transition check and causes inconsistent viability verdicts.
   - *Hybrid struct (`summary` + optional typed thresholds) (selected):* Keeps prose flexibility while making `minLevel`, `requiredAscendancy`, `requiredSkills`, `requiredKeystones`, `requiredUniques`, `minSpirit`, and `minAttributes` checkable against PoB snapshots or self-check checklists.
3. **Keeping `schemaVersion: 1` with bidirectional dual-sync vs. clean `schemaVersion: 2` model**
   - *Dual-sync under `schemaVersion: 1` (rejected by author):* Author confirmed backward compatibility with v0.2.0 `state.json` is not required, so maintaining legacy dual-sync adds unnecessary complexity.
   - *Clean `schemaVersion: 2` model (selected):* Uses `buildProfile` as the single canonical source of build metadata.

## Key Decisions & Staging for Next Steps

1. **MCP Surface Change (Resolved — Separate):** Add a dedicated 6th MCP tool, `poe2_build_profile`, with `get_context`, `set`, `mark_checked`, `set_transition`, `commit_transition`, and `cancel_transition`.
2. **State Schema Compatibility (Resolved — No v0.2.0 Compatibility Required):** Move `state.json` cleanly to `schemaVersion: 2` with `buildProfile` as the single canonical source of build metadata (no dual-sync or legacy migration layer required).
3. **24h Refresh Fallback & Dual-Mode Transition Gate (Resolved — Delegated & Locked):** Apply the 24-hour TTL only to `guideUrl`-backed profiles; on web-fetch failure (e.g., Cloudflare/offline), record `lastCheckError`/`lastCheckAttemptAt` and answer using the cached profile with a 1-line warning instead of looping or blocking. Use dual-mode `coreLogic` verification (`pob_calculated` when a PoB snapshot exists, `guide_text_only` self-check checklist with zero fabricated numbers otherwise).
4. **`coreLogic` Schema (Resolved):** Use the lightweight hybrid `BuildCoreLogic` structure (`summary` + optional typed thresholds) for key-point-logic transition gating.
