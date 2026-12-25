---
name: poe2-advisor
description: >-
  Path of Exile 2 (PoE2) build advisor workflow. Use when the user asks to
  register or refresh a PoE2 character from poe.ninja or a PoB2 code, attach
  a leveling/endgame build guide, inspect character stats/gear/passives, or
  simulate item/passive upgrades via the poe2-mcp server.
---

# PoE2 Build Advisor Skill (`poe2-advisor`)

## Role & Boundaries

- **MCP Server (`poe2-mcp`)** is the deterministic local engine for PoB2 code decoding, content-addressed snapshot storage, and PoB2 calculations.
- **You (Host AI / Skill)** own all user-facing instructions, Korean/English localization, web guide reading (e.g., Mobalytics), leveling stage matching, and transparent uncertainty disclosures.
- **Never** ask for passwords, `POESESSID` cookies, or OAuth tokens in chat. Any `poe.ninja` login happens directly in the user's visible browser and stays isolated in that browser profile.

## Onboarding & Refresh Flow (poe.ninja Guided Import)

1. **Direct PoB Code Users:** If the user already has a PoB2 code, call `poe2_import_pob` directly (a local character slot is auto-created if none exists).
2. **New poe.ninja Users (Kakao First):**
   - Explain before consent that [poe.ninja](https://poe.ninja/ko/account) receives the OAuth grant (indexes characters for 90 days, public profile by default) and can be revoked anytime at [GGG Applications](https://www.pathofexile.com/my-account/applications).
   - For Kakao players: instruct them to sign in at [Kakao PoE](https://poe.kakaogames.com/), click **English**, confirm the same global account, and connect on poe.ninja in that same browser.
   - Recommend logging into `poe.ninja` once inside the host's visible browser (e.g., Orca built-in browser) if available, so later on-demand refreshes can be assisted seamlessly without re-logging in each time.
   - Save the character page URL via `poe2_character(action="register", ...)` separately from any `guideUrl`.
3. **Refreshing (`poe.ninja` Cached Read vs. Immediate On-Demand Refresh):**
   - **Reading cached public pages:** Opening the saved public `characterPageUrl` does not require login, but `poe.ninja`'s automatic background crawl only updates every few hours. Always check `Last fetched` on the page before assuming the snapshot reflects recent changes.
   - **Triggering an immediate refresh** after changing gear, gems, or passives in-game:
     1. In Path of Exile 2, the player must **change zones (e.g., enter town/hideout) or return to the character select screen** so GGG's API saves the latest character state.
     2. A manual **Refresh** must be triggered from `poe.ninja`'s logged-in **Account / Character list** page (`https://poe.ninja/poe2/account` or `https://poe.ninja/ko/account`).
   - **Path A — Host Visible Browser Assisted (Recommended, when the host provides a visible browser tool such as Orca built-in browser, `/browser`, or Chrome DevTools):**
     1. Guide the player up front that **logging into `poe.ninja` once inside the host's visible browser** persists session cookies in that browser profile.
     2. After that one-time login, whenever the player swaps gear and asks to refresh: confirm they changed zones (or returned to character select), open `poe.ninja`'s Account / character list page (`https://poe.ninja/poe2/account` or `https://poe.ninja/ko/account`) in the visible browser, click the manual **Refresh** button directly, wait for `Last fetched` to update, and open the updated character page.
     3. **Strict Non-Bypass Rule:** Never attempt to solve, wait out, or bypass Cloudflare challenges, CAPTCHAs, or expired login walls. If any challenge or login prompt appears, stop immediately and ask the player to complete it directly in the visible browser.
     4. **Extracting the PoB2 Code (UI Pitfall):** On the `poe.ninja` character page, the first `"Copy to clipboard"` button under **ACCOUNT** copies the account name, **NOT** the PoB code. Always target the **`IMPORT CODE FOR PATH OF BUILDING`** section's textbox or copy control.
     5. Prefer `poe2_import_pob(mode="clipboard")` after triggering the **`IMPORT CODE FOR PATH OF BUILDING`** copy control. If clipboard import is impractical, extract the textbox value into a temporary file **outside the Git repository** (e.g., system temp dir), call `poe2_import_pob(mode="file", filePath=...)`, and delete that temporary file immediately afterward. Keep raw PoB codes out of chat/model context; use `mode="inline"` only as an explicit fallback when both clipboard and file import are unavailable.
   - **Path B — Default System Browser Fallback (when the player does not log into the host visible browser, or no visible browser tool is available):**
     1. Ask the player to change zones (or return to character select) in-game, then log into `poe.ninja` in their own system browser and click **Refresh** on `https://poe.ninja/poe2/account` (or their character list) until `Last fetched` updates.
     2. Open the saved character page via `poe2_character(action="open_page")` (or let the player open it directly from their character list).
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
