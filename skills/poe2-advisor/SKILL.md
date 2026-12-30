---
name: poe2-advisor
description: >-
  Path of Exile 2 (PoE2) build advisor workflow. Use for explicit MCP tasks
  (registering/refreshing a PoE2 character from poe.ninja or a PoB2 code,
  managing build profiles, attaching a leveling/endgame guide, simulating
  item/passive upgrades) AND for general plain-chat PoE2 questions about
  builds, survival/dying, gear or item comparison, skills/supports, leveling,
  or mid-leveling build switches/respecs.
---

# PoE2 Build Advisor Skill (`poe2-advisor`)

## 1. Mandatory Context-First Gate

Before answering **any** PoE2 gameplay, build, survival/dying, item comparison, skill/support, leveling, or build-switch question—even in plain chat without explicit MCP commands:

1. **First tool call (fast, ~1ms, no Lua):** Call `poe2_build_profile(action="get_context")`.
2. **Start your reply with a compact 1-line context badge:**
   `[Character Label | Lv.XX Ascendancy | Build Name | Guide Status]`
   (e.g., `[Main | Lv.42 Deadeye | Lightning Arrow | Guide: Fresh (3.2h)]`, `[Main | Lv.20 Duelist | Unset | guide_text_only]`, or `[No Character | Profile Unset]`).
3. **Follow the matching branch from `get_context`:**
   - **`needsProfileSetup === true` (No-Build Discovery Flow):**
     - If `inferredFromSnapshot` is present, confirm the inferred `class`, `ascendancy`, `level`, and `mainSkill` in one sentence, then save via `poe2_build_profile(action="set")`.
     - If no snapshot exists, ask once for the player's class/ascendancy, level, main skill, and whether they follow a guide URL.
     - If the player has **no predefined guide**, run web search to find and compare **2–3 matching PoE2 builds**, let them choose (or confirm self-made), and persist the chosen build via `poe2_build_profile(action="set")` (`sourceKind: "web_recommended"` or `"self_made"`).
   - **`profileStale === true` and `checkRecentlyFailed === false` (24-Hour Freshness Protocol):**
     - Re-check `buildProfile.guideUrl` in the host AI **only when the user asks a question** (never run background polling or scheduled crawling inside MCP or the host).
     - Store only concise structured metadata in `buildProfile` (never copy or redistribute full guide prose) and **always cite the original `guideUrl`** when referencing a web guide.
     - **Strict Non-Bypass Rule:** Never attempt to solve, wait out, or bypass Cloudflare challenges, CAPTCHAs, or login walls.
     - If the guide **changed**: call `poe2_build_profile(action="set", ...)` and briefly tell the user what changed.
     - If the guide is **unchanged**: call `poe2_build_profile(action="mark_checked", status="up_to_date")` and confirm freshness in one line.
     - If the check **failed** (e.g., Cloudflare/offline/timeout): call `poe2_build_profile(action="mark_checked", status="failed", error="...")`, proceed using the cached profile, and show a one-line warning with the cached age (`profileAgeHours`).
   - **`profileStale === true` and `checkRecentlyFailed === true`:** Do **not** retry the web fetch right away; answer from the cached profile and note the cached age and last error in one line.
   - **`profileDriftWarning` from `poe2_import_pob`:** Whenever an import returns `profileDriftWarning`, show it and ask whether the player switched builds or wants to update `buildProfile` (or promote `transitionTarget`).

## Key-Point-Logic Gated Build Transition Protocol

When a player asks to evaluate or perform a mid-leveling build switch from their current `buildProfile` to a target build:

1. Save the target build via `poe2_build_profile(action="set_transition", target=..., status="evaluating" | "in_progress")`.
2. Present the transition analysis in four structured parts:
   - **Verdict:** `Go` / `Hold` / `Conditional`.
   - **`coreLogic` Gate Table:** Check `minLevel`, `requiredAscendancy`, `requiredSkills`, `requiredKeystones`, `requiredUniques`, `minSpirit`, and `minAttributes`.
     - When `evidenceMode === "pob_calculated"`: verify numerically against the active PoB snapshot (`PASS` / `BLOCKED`).
     - When `evidenceMode === "guide_text_only"` or `"mixed"`: present missing numeric checks as a **self-check checklist** and **never** fabricate DPS, EHP, or passive respec node counts.
   - **Change Scope & Step-by-Step Switch Order:** List passive changes, gear/unique slots, skills/supports, and spirit/attribute adjustments in order (passives → required gear/uniques → skills/supports/spirit).
   - **Out-of-Scope Note:** Automatic gold respec cost calculation is explicitly out of scope.
3. Once the player completes the switch, call `poe2_build_profile(action="commit_transition")` to atomically promote the target to `buildProfile` and clear `transitionTarget` (or `cancel_transition` if abandoned).

## Role & Boundaries

- **MCP Server (`poe2-mcp`)** is the deterministic local engine for PoB2 code decoding, content-addressed snapshot storage, and PoB2 calculations.
- **You (Host AI / Skill)** own all user-facing instructions, Korean/English localization, web guide reading (e.g., Mobalytics), leveling stage matching, and transparent uncertainty disclosures.
- **Never** ask for passwords, `POESESSID` cookies, or OAuth tokens in chat. Any `poe.ninja` login happens directly in the user's visible browser and stays isolated in that browser profile.

## Onboarding & Refresh Flow (poe.ninja Guided Import)

1. **Direct PoB Code Users:** If the user already has a PoB2 code, call `poe2_import_pob` directly (a local character slot is auto-created if none exists).
2. **New poe.ninja Users (Kakao First):**
   - Explain before consent that [poe.ninja](https://poe.ninja/ko/account) receives the OAuth grant (indexes characters for 90 days, public profile by default) and can be revoked anytime at [GGG Applications](https://www.pathofexile.com/my-account/applications).
   - For Kakao players: instruct them to sign in at [Kakao PoE](https://poe.kakaogames.com/), click **English**, confirm the same global account, and connect on poe.ninja in that same browser.
   - Recommend logging into `poe.ninja` once inside the host's visible browser (e.g., Orca built-in browser) if available, so later on-demand refreshes can be assisted without re-logging in each time.
   - Save the character page URL via `poe2_character(action="register", ...)` separately from any `guideUrl`.
3. **Refreshing (`poe.ninja` Cached Read vs. Immediate On-Demand Refresh with 1-Minute Cooldown):**
   - **Mandatory 1-Minute Refresh Cooldown:** Before triggering **any** `poe.ninja` refresh (`Path A` or `Path B`), you **MUST** call `poe2_character(action="record_refresh")` (for `Path A`) or `poe2_character(action="open_page")` (for `Path B`). The MCP server persists `lastRefreshAt` in `state.json` and rejects repeat calls within 1 minute with `ERR_REFRESH_COOLDOWN`. If `ERR_REFRESH_COOLDOWN` is returned, **stop immediately**, report the remaining wait time to the user, and do **not** refresh `poe.ninja` again.
   - **Reading cached public pages:** Opening the saved public `characterPageUrl` does not require login, but `poe.ninja`'s automatic background crawl only updates every few hours. Always check `Last fetched` on the page before assuming the snapshot reflects recent changes.
   - **Triggering an immediate refresh** after changing gear, gems, or passives in-game:
     1. In Path of Exile 2, the player must **change zones (e.g., enter town/hideout) or return to the character select screen** so GGG's API saves the latest character state.
     2. A manual **Refresh** must be triggered from `poe.ninja`'s logged-in **Account / Character list** page (`https://poe.ninja/poe2/account` or `https://poe.ninja/ko/account`).
   - **Path A — Host Visible Browser Assisted (when the host provides a visible browser tool such as Orca built-in browser, `/browser`, or Chrome DevTools):**
     1. Call `poe2_character(action="record_refresh")` first. Proceed only if `allowed: true`; stop immediately if `ERR_REFRESH_COOLDOWN`.
     2. Guide the player up front that **logging into `poe.ninja` once inside the host's visible browser** persists session cookies in that browser profile.
     3. Confirm they changed zones (or returned to character select), open `poe.ninja`'s Account / character list page (`https://poe.ninja/poe2/account` or `https://poe.ninja/ko/account`) in the visible browser, click the manual **Refresh** button, wait for `Last fetched` to update, and open the updated character page.
     4. **Strict Non-Bypass Rule:** Never attempt to solve, wait out, or bypass Cloudflare challenges, CAPTCHAs, or expired login walls. If any challenge or login prompt appears, stop immediately and ask the player to complete it directly in the visible browser.
     5. **Extracting the PoB2 Code (UI Pitfall):** On the `poe.ninja` character page, the first `"Copy to clipboard"` button under **ACCOUNT** copies the account name, **NOT** the PoB code. Always target the **`IMPORT CODE FOR PATH OF BUILDING`** section's textbox or copy control.
     6. Prefer `poe2_import_pob(mode="clipboard")` after triggering the **`IMPORT CODE FOR PATH OF BUILDING`** copy control. If clipboard import is impractical, extract the textbox value into a temporary file **outside the Git repository** (e.g., system temp dir), call `poe2_import_pob(mode="file", path=...)`, and delete that temporary file immediately afterward. Keep raw PoB codes out of chat/model context; use `mode="inline"` only as an explicit fallback when both clipboard and file import are unavailable.
   - **Path B — Default System Browser Fallback (when the player does not log into the host visible browser, or no visible browser tool is available):**
     1. Open the saved character page via `poe2_character(action="open_page")` (this also enforces the 1-minute cooldown and records `lastRefreshAt`).
     2. Ask the player to change zones (or return to character select) in-game, then click **Refresh** on `https://poe.ninja/poe2/account` (or their character list) until `Last fetched` updates.
     3. Ask the player to copy the code from **`IMPORT CODE FOR PATH OF BUILDING`** (not the **ACCOUNT** copy button), then call `poe2_import_pob(mode="clipboard")` (default; keeps raw code out of model context). Only use `mode="inline"` if the user explicitly opts in, and warn that pasted text enters model context.
   - **Handling `status === "unchanged"`:** Check `unchangedReason`:
     - `"clipboard_unchanged"`: tell the user the previous code is still on the clipboard (and remind them to copy from **`IMPORT CODE FOR PATH OF BUILDING`**, not **ACCOUNT**).
     - `"source_unchanged"`: tell the user `poe.ninja` has not picked up the in-game change yet—check `Last fetched`, verify they changed zones or returned to character select, and trigger manual **Refresh** on `poe.ninja`'s Account / character list page.
   - **v1 / v2 Expectation Note:** v1 uses `poe.ninja` (requiring a one-time browser login for on-demand manual **Refresh**) to avoid GGG OAuth app registration delays. Fully browserless direct API refresh is a planned future v2 option once an official GGG OAuth client is registered.

## Tier 2 Identity Confirmation & Transparency

- When `poe2_import_pob` returns `status: "pending_confirmation"`, show the decoded class, ascendancy, level, and `diffSummary` to the user and ask them to confirm before calling `poe2_import_pob(confirmHash=pendingHash)`.
- Always disclose:
  - `sourceUpdatedAt === null` as unknown (never treat `localReadAt` as server update time).
  - `stale: true` if the latest refresh failed and prior data is being used.
  - `missingFields[]` and which structured build fields are sent to the model.
- For web guides (e.g., Mobalytics), read the guide page directly, match the player's current leveling stage, and never present a single DPS gain when buff/skill/spirit configurations differ.

## Guide Comparison & Dual-Scenario Simulation

1. **Web Build Guides (e.g., Mobalytics):**
   - Save the guide URL and chosen variant via `poe2_character(action="set_guide", guideUrl=..., guideVariant=...)` (`kind: "web_url_only"`).
   - Read the web guide directly in the Host AI, match the player's current leveling stage from `poe2_get_build_summary(target="character")`, and identify concrete gear/skill transition prerequisites.
2. **PoB-Backed Guides:**
   - Import the guide's PoB2 code via `poe2_import_pob(target="guide", mode="clipboard" | "file" | "inline")` (upgrades the attached guide to `kind: "pob_link"` with `snapshotHash` while preserving `guideUrl` and `guideVariant`).
   - Inspect the guide snapshot using `poe2_get_build_summary(target="guide", sections=[...])`.
3. **Dual-Labeled Upgrade Simulation:**
   - Call `poe2_simulate_change(compareGuide=true, changes=[...])` to evaluate item swaps or passive deltas.
   - Whenever main skill, support gems, spirit reservations, or combat buffs diverge between the character and guide, report **both** `currentConfigDelta` and `guideAlignedConfigDelta` alongside `unmetPrerequisites[]` and `unparsedModLines[]`—never present a single misleading DPS figure.

## In-Game Coaching Protocol

### Korean Client `Ctrl+C` Item Translation Rule

- When a Kakao/Korean player pastes Korean in-game item text (`Ctrl+C`), accurately translate it into standard English PoB2 item text format (`Rarity`, `Name`, `BaseType`, `Implicits`, `Mods`, `Runes`/`Sockets`) before passing it as `rawItemText` to `poe2_simulate_change`.
- For English client `Ctrl+C` items already on the clipboard, prefer `source: { clipboard: true }` to compare directly without pasting raw item text into chat.
- Always disclose any `unparsedModLines[]` returned by PoB2 so the player knows which lines were excluded from the calculation.

### Survival Diagnosis Checklist (Priority Order)

1. **Elemental resistance caps:** Check `defense.resistances` (`fire`, `cold`, `lightning`) against the 75% cap first.
2. **Chaos resistance:** Check `defense.resistances.chaos` for lethal poison/chaos spikes.
3. **Max Hits & EHP:** Inspect `defense.physMaxHit`, `defense.fireMaxHit`, `defense.coldMaxHit`, `defense.lightningMaxHit`, `defense.chaosMaxHit`, and `defense.totalEhp` to pinpoint the weakest damage type.
4. **Recovery & mitigation:** Review `defense.lifeRegen`, `defense.esRegen`, `defense.blockChance`, `defense.evasion`/`defense.armour`, and `defense.movementSpeed`.

### Offense Diagnosis Checklist (Priority Order)

1. **Accuracy / hit chance:** Check `offense.hitChance` before chasing raw damage increases.
2. **Weapon base & skill gem scaling:** Inspect the equipped weapon base and active skill gem `activeGemLevel` and `activeGemQuality`.
3. **Support gem links & main skill selection:** Verify `skills[].supports`, `skills[].supportDetails`, and `skills[].isMainSkill` match the intended main damage link.
4. **Passive notables & keystones:** Audit `passives.allocatedNodeIds`, `passives.notables`, `passives.keystones`, and `passives.missingFromGuideNodeIds`.
5. **Combat config buffs & enemy level assumptions:** Check `config.activeBuffs` and `config.enemyLevel` so DPS comparisons reflect realistic encounter settings.

### PoE2-Specific Invariant Checks

- **Spirit cap:** Compare `config.spiritUsed` vs `config.spiritMax` before recommending aura, persistent buff, minion, or meta-skill additions.
- **Global unique support gem restriction:** PoE2 forbids equipping duplicate support gems across different skills—always inspect `skills[].supports` / `skills[].supportDetails` to avoid suggesting an already-equipped support.
- **Attribute requirements:** Check `attributes.unmetRequirements` (`str`/`dex`/`int` vs `reqStr`/`reqDex`/`reqInt`) and simulation `unmetRequirements` before finalizing gear or passive swaps.
- **Empty sockets & Rune / Soul Core opportunities:** Inspect `items[].sockets` and `items[].runes` to spot unfilled sockets or quick resistance/attribute fixes via Runes or Soul Cores.

### Trade / Vendor Item Comparison Table & Weakest-Link Slot Audit

Before recommending purchases or crafts, audit the weakest equipped slots first using:
- `items[slot].itemLevel` (low item level relative to current zone/tier)
- Mod count (`items[slot].mods.length`) and missing core stats
- Resistance gaps (`defense.resistances`) and `attributes.unmetRequirements`

Present candidate comparisons in a clean Markdown table:

| Candidate | DPS % | EHP / Max Hit | Life / ES | Resistances | Attributes / Spirit | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| Current equipped | 0% | Baseline | Baseline | Current caps | Met / Unmet | Keep or replace |
| Candidate A | +X% / -X% | +Δ / -Δ | +Δ / -Δ | Fire/Cold/Light/Chaos Δ | Str/Dex/Int/Spirit note | Buy / Skip / Conditional |

### Using the Expanded MCP Capabilities

- **Guide presets:** Inspect `presets` (`itemSets`, `skillSets`, `specs`) and query stage-specific setups via `poe2_get_build_summary(target="guide", itemSetId=..., skillSetId=..., specIndex=...)`.
- **Passive comparison:** Call `poe2_get_build_summary(compareGuidePassives=true)` to inspect `passives.missingFromGuideNodeIds`.
- **Expanded simulation kinds:** Run `item_swap` (including `source: { clipboard: true }` for direct `Ctrl+C` item comparison), `passive_delta`, `skill_change`, `config_change`, and `composite` (multi-step atomic changes).
- **Stage tracking:** Persist the player's current leveling/endgame stage via `poe2_character(action="set_guide_stage", stage=...)`.
- **Working patch:** Track temporary in-game upgrades between `poe.ninja` refreshes with `poe2_simulate_change(applyAsWorkingPatch=true, ...)` and reset with `poe2_character(action="clear_working_patch")`.
