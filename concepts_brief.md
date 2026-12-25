# A Windows build advisor for Path of Exile 2

* **Author:** SangBinSong
* **Date:** 2026-12-25
Revised concept. Synthetic PoB2 calculations and a poe.ninja browser import succeeded; the selected guided PoB-code import workflow, plugin installation, desktop PoB2 login, and add-on refresh remain untested end to end.

## Overview

Path of Exile 2 (PoE2) is the game—verified on a Kakao Windows install—and Path of Building for PoE2 (PoB2) is a separate build calculator whose installation is never assumed. Evaluate supported player-facing exports from the game and official services rather than assuming game installation provides character access or OAuth. No upstream PoB2 contributions or hosted backend.

A player selects a Kakao character and attaches a guide once. In Codex or Antigravity they ask what to fix next. Report the character, last successful refresh, matching guide stage and evidence for each recommendation. Preserve the preference to avoid a separate PoB2 installation.

## Analysis

### First use and player-controlled refresh

**Selected first-release path: guided import from poe.ninja.** The player uses the site's own login and character refresh. A saved profile link is a shortcut. A PoB code supplied by the player is the build input. The plugin needs no service account, browser automation, hosted backend or direct OAuth grant. A player who already has a PoB code can skip linking. This decision prioritizes a repeatable import over unattended refresh. Each update requires copying a fresh code. This interaction has not been tested end to end.

1. **Connect my character.** Offer one guided entry. Explain that [poe.ninja](https://poe.ninja/ko/account) receives the OAuth grant, can index characters for 90 days and defaults to a public profile. Show privacy and revocation steps before consent. For Kakao, start at [Kakao PoE](https://poe.kakaogames.com/), sign in to the game site, use English, verify the same account, then connect on poe.ninja in that browser. Existing connections go directly to the PoE2 roster. Never request credentials in chat.
2. **Select on site.** Choose PoE 2 characters, refresh the list if missing, open the character and use the individual refresh even if the ladder says level too low. Save the character page link locally once, separate from the guide URL. If the export lacks character identity or league, display the decoded class, level, and key item summary and mark identity as **user-confirmed** (not export-verified). Offer switching and unlinking. Removing a local shortcut does not revoke access in [GGG settings](https://www.pathofexile.com/my-account/applications).
3. **Refresh my character.** Open the saved character page. Guide the player through [individual refresh](https://poe.ninja/posts/dawn-of-the-hunt), checking the last import time and copying the Path of Building code. The primary privacy-preserving ingest path is an explicit, user-triggered **local MCP clipboard read** or **reading from a local file path** so raw input never enters model context; never poll the clipboard or expose unrelated contents to the model. Pasting a code directly into Codex or Antigravity chat is only an opt-in fallback and *does* expose the pasted text to the model. Before XML parsing, enforce both a **raw input size cap** and a **bounded decompression (decompressed byte limit)** against decompression bombs, validate PoB2 format, and apply a two-tier identity check: (1) hard-reject PoE1 vs. PoE2 format mismatches, class/ascendancy mismatches, or corrupt payloads; (2) when character name or league are absent from the XML, display decoded class, level, and key item diff for user confirmation rather than claiming an automated match. Reject invalid inputs without echoing them. Store a snapshot content hash: when the code is unchanged, report no observed change and distinguish *"poe.ninja has not picked up your in-game change yet (check last-import time / cooldown)"* from *"the previous code was still on the clipboard."* Never claim that a local read proves a fresh server fetch.
4. **Confirm the result.** Display the source, selected character, `source update time` (explicitly marked **unknown** unless present in the payload—never inferred from local read time), last successful local read, identity verification status (`export-verified` vs. `user-confirmed`), and missing fields. Opening a site, pressing Done or reading an unchanged page does not prove a source update. Preserve prior data with a stale label on failure. Offer the appropriate next action for expired login, wrong account, missing character, cooldown or unsupported data. Keep engine software updates separate and opt-in.

Acceptance test on both hosts: start with a fresh profile, connect without developer instructions, find a low-level character, change an equipped item in game, refresh on the external site and verify the changed item in the plugin. Repeat after switching hosts, with an expired session and with a failed refresh. A user should be able to identify which character and snapshot the advice used. This is a proposed workflow, not a passed test.

### Direct Kakao website lookup and in-game guide direction (out of scope for v1)

**Status: Out of scope for distributed v1** (retained only as a personal/diagnostic observation, not an active plugin workflow or browser-automation path). The [Kakao PoE2 character list](https://poe2.kakaogames.com/kr/my-account/characters) is separate from the PoE1 account profile. In a signed-in browser the player-facing inventory button opened a character-specific URL. Reloading preserved the selection. Both equipped weapon tooltips showed base type, damage range, attack rate and modifiers where present. This observation required no access through poe.ninja or separate PoB2 installation, but showed no equipped skill list, passive allocation or whole-character export. Equipment changes after gameplay and automated access in distributed software were not verified. Do not merge partial equipment views with stale skill or passive data without identifying both sources and times.

The [in-game planner specification](https://www.pathofexile.com/developer/docs/game) describes importing third-party guides in JSON .build files. The Windows BuildPlanner directory contained zero .build files at inspection. Use this format for guide delivery only. No current-character export from the installed game was established.

### Kakao sign-in test

In one browser session, the signed-in [Kakao PoE site](https://poe.kakaogames.com/) offered an English link through `/login/transfer`. After the player handled the updated terms, the [global profile](https://www.pathofexile.com/my-account) showed the same account name and discriminator. The observed Characters selector listed only PoE 1 realms.

The same session reached the [poe.ninja](https://poe.ninja/ko/account) OAuth consent screen without another login. After the player approved access, refreshing the PoE2 roster returned two characters. A level 6 Duelist marked below the ladder threshold still imported through the individual refresh button. The resulting page showed stats, skills, passive tree controls, equipment slots and a PoB code. This verifies access through poe.ninja's registration only. Direct plugin authorization, token renewal and subsequent imports after game changes remain untested. No account identifiers or credentials are recorded here.

### Distribution and access decision

The signed-in [applications page](https://www.pathofexile.com/my-account/applications) showed the existing grant and a revoke control. No self-service registration option was visible. The [poe.ninja API policy](https://poe.ninja/docs/api) excludes character, profile, build and PoB endpoints from third-party use. A browser test does not establish a supported plugin integration.

The user can refresh on demand at the source. Direct plugin account access remains unresolved and is outside the selected first-release path. Never copy credentials from another application. [GGG guidelines](https://www.pathofexile.com/developer/docs) limit each registration to one product and currently report that new applications cannot be processed. Check the distribution conditions separately.

### Parked Alternative: Desktop PoB2 bridge (requires separate approval)

A [third-party Desktop PoB2 bridge](https://github.com/HivemindOverlord/poe2-mcp/blob/main/pob_addon/README.md) exists but is **parked outside v1**. It requires a separate desktop PoB2 installation, modifies `Launch.lua` (needing a restart), writes authentication fields into PoB2 settings, and performs sequential tree/item imports that can leave mixed timestamps or overwrite unsaved builds. Revisit only if separately approved, starting on an isolated portable copy with strict secret filtering and read-only build isolation.

### Windows test of PoB2 v0.28.0

The [portable release](https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/releases/tag/v0.28.0) matched the GitHub SHA-256 digest `c16c5187a75c4ebab14875ec69bd3e67941423b14cc9077f838d424d90a71d60`. A temporary PowerShell host loaded the shipped x64 lua51.dll and ran the tagged [HeadlessWrapper](https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/blob/v0.28.0/src/HeadlessWrapper.lua) with [_SimpleGraphic.def.lua](https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/blob/v0.28.0/src/_SimpleGraphic.def.lua). Both scripts came from source separately.

The tested subset kept all portable Lua files except TreeData/0_* plus the two scripts, lua51.dll, lua-utf8.dll, z.dll, zlib1.dll, manifest.xml, LICENSE.md and help.txt. Its 1,298 files totaled 41,636,090 bytes and 6,179,372 bytes in a local test ZIP. This excludes the host and plugin. The original download was 495,745,946 bytes. Minimum size and selective network transfer remain untested.

Full and reduced headless runs agreed for synthetic Master at Arms inputs with no allocated passives. Level 20 and 40 life was 278 and 518. With a +50 life Iron Ring and a Shortsword, life reached 568. Changing the sword's increased physical damage from 10% to 100% changed Charged Slash TotalDPS from 3.657436 to 6.400513. These are regression examples only. Both runs reported the same 12 missing node IDs. Check tree coverage and desktop parity before relying on advice.

The [account module](https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/blob/v0.28.0/src/Classes/PoEAPI.lua) uses LaunchSubScript, which is empty in the headless definitions. A harmless probe returned zero values. The wrapper alone cannot perform the existing login flow. No tokens or real characters were used.

Keep upstream binaries out of Git. Notify the user when a compatible engine update is available and wait for explicit approval before downloading or activating it. **v1 acquisition path:** on explicit approval, download the tagged official PoB2 portable ZIP (~496 MB) directly from GitHub Releases, verify its SHA-256 digest, and extract only the required ~41 MB subset locally (defer any smaller redistributed bundle until licensing and hosting are separately cleared). On refusal keep the installed version and flag any incompatible data. Test a staged replacement before switching and preserve rollback.

### What could block a release

* **Guided onboarding and identity.** Test guided first-time onboarding, the Kakao-to-global transfer instructions, wrong-account and wrong-character detection (including when XML lacks name/league), and independent GGG and Steam onboarding checks. Keep the sign-in provider, saved character link, league (when known), and user-confirmed identity together. If a link or code becomes ambiguous, ask for confirmation before applying a guide.
* **Engine distribution.** The [PoB2 headless wrapper](https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/blob/dev/src/HeadlessWrapper.lua#L58-L71) loads XML and character JSON. This makes a local subset engine worth testing. The [license file](https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/blob/dev/LICENSE.md) covers multiple components. Inventory the actual runtime, libraries, data and assets and review redistribution and notice requirements separately from publication of the plugin source.
* **Valid comparisons.** The headless wrapper warns that *character JSON* import leaves the main skill and configuration unset. Do not assume the same behavior applies identically to **poe.ninja PoB XML codes**; verify directly in Steps 1–2 whether main skill, gem links, spirit reservations, and combat config are populated or defaulted. Show known equipment and passive differences immediately. Withhold a single damage estimate until the skill and combat assumptions match, or report separately labeled scenarios. For example, if a guide enables a buff, first compare both builds without it, then test whether the player can sustain it. A settings difference alone cannot justify a gear purchase.

### How to keep the workflow small

| Tension | Proposed approach | Cost or failure mode |
| --- | --- | --- |
| Privacy and zero plugin credentials | Plugin holds zero game or site credentials. Keep raw clipboard/file PoB codes local to MCP and expose only structured build fields to the host model. | Chat-paste fallback still exposes pasted text to the model; test invalid inputs and decompression bounds. |
| Calculation options | Use the reduced headless PoB2 worker on snapshot copies for v1 calculations and simulations. Validate numerical parity against desktop PoB2 during release testing. | Check version parity, startup cost, and missing tree coverage before relying on advice. |
| Many guide formats and reliable advice | Use a reader per source that records available stages, variants, prerequisites, patch, assumptions, missing fields and evidence links in a common format. | Readers can break when sites change. A single endgame snapshot may provide no leveling path. Show uncertainty and ask only if the choice changes the advice. |

[Codex](https://developers.openai.com/plugins/build/plugins) and [Antigravity](https://antigravity.google/docs/build-plugins/) document portable plugin and MCP manifests. Test both hosts on Windows. Keep the selected guide URL, variant, last confirmed stage, retrieval time, reader version, character shortcut, and snapshot content hashes in a **single shared local state directory on Windows** protected by **local file locking** for concurrent host invocations. Let players inspect, replace or unlink a guide. Validate migrations on a copy.

On failure, show the age of any saved result and how to recover. Offer a local diagnostic report with stage, timing, error code and versions. Exclude credentials, identifiers, raw links and payloads. Explain which character details the host sends to its model.

## Goals vs. Non-Goals

* **In scope (v1 MVP).** A distributable Windows plugin for Codex and Antigravity, Kakao first, guided poe.ninja PoB-code import, reduced headless core offense/defense/passive/item read and delta simulation, and one proven PoB-backed guide format with ranked, evidence-based advice.
* **In scope (Post-v1).** Full PoB2 simulation parity, additional per-site guide readers, independent GGG and Steam verification, and public source release where permissions allow.
* **Out of scope (v1).** Contributing integration features to PoB2, operating a hosted backend, unattended account refresh, direct Kakao website scraping/automation, desktop PoB2 bridge integration, trade/market pricing and budget optimization, or modifying the game.

## Alternatives Weighed

* A hosted sign-in broker would add the server the project excludes. Reusing another product's registration conflicts with GGG's product rule.
* Saved XML permits offline analysis but cannot refresh account data. The tested standalone headless wrapper lacks working login functions.
* Reimplementing formulas or exposing every internal function as a separate tool risks drift with each patch. Prefer a small set of tools with discoverable detail and a published coverage checklist. This is a proposal pending parity tests.

## Key Decisions & Staging for Next Steps

1. **Validate the guided handoff.** Import a known PoE2 code, then repeat with a changed item. Test wrong character, unchanged code, truncated input, missing skills and expired external login. Compare decoded equipment, gems and tree against the source. Do not require account tokens or a separate desktop PoB2 installation.
2. **Test the engine independently.** On clean Windows, load permitted test snapshots without PoB2 installed. Compare items, skills, passives, configuration, offense, defense and simulated changes with the same upstream release. Record missing features and numeric tolerances. Recalculate after version changes. Test that unset skills prevent misleading rankings.
3. **Prove one guide end to end.** Start with a staged guide containing a PoB link. Test a missing stage and a changed page. Evaluate Mobalytics, poe.ninja and PoB links separately for permitted access and available fields. Rank changes by prerequisites, expected gains and losses under shared conditions. Explain what remains unknown.
4. **Verify both hosts.** Switch hosts and characters, trigger concurrent local invocations and simulate a failed update. Confirm the shared local state directory and file locking keep the saved guide on the right character, old results are labeled, and simulations leave the imported build unchanged. Demonstrate full coverage before claiming it.

Seven independent reviews covered the initial concept. The revised guided-import concept has undergone a targeted EGM review and incorporates those fixes; final user sign-off is pending before Detailed Design.
