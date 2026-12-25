# POE2 Build Advisor Plugin — Detailed Design (v1 MVP)

* **Author:** SangBinSong
* **Date:** 2026-12-25
* **Status:** Draft (derived from reviewed [concepts_brief.md](concepts_brief.md) and [HANDOFF.md](HANDOFF.md))
* **Target Hosts:** Codex and Antigravity on Windows (Kakao PoE2 first; GGG/Steam in Post-v1)

---

## 1. Scope & Architecture Overview (v1 MVP)

The plugin helps a Path of Exile 2 (PoE2) player attach a character and a build guide once, then ask what to upgrade next based on their current leveling/progression stage.

* **Zero hosted backend:** All parsing, storage, and PoB2 calculations run locally on Windows.
* **Zero plugin-held credentials:** No game passwords, `POESESSID` cookies, or OAuth tokens are requested or stored.
* **No desktop PoB2 assumption:** Uses a reduced headless PoB2 runtime subset extracted locally on opt-in approval.
* **No upstream PoB2 contributions:** Consumes tagged official releases read-only.

### Layer Split

| Layer | Responsibility |
| --- | --- |
| **MCP Server (deterministic local engine)** | Character snapshot ingest & validation, local state store & file locking, opt-in PoB2 runtime manager, reduced headless PoB2 worker, calculation & delta simulation, guide fetching/parsing into normalized schema, sanitized diagnostics. |
| **Skill / Host AI (reasoning layer)** | Guided onboarding & refresh prompts, guide stage matching, prerequisite-aware upgrade ranking, evidence-backed Korean/English explanations, explicit uncertainty & missing-field disclosure. |

### Explicitly Out of Scope (v1)

* Unattended/background account auto-refresh (GGG OAuth registration is currently paused; poe.ninja character/PoB APIs are closed).
* Direct Kakao website scraping or browser automation in distributed builds.
* Desktop PoB2 bridge integration (parked alternative; requires separate approval).
* Trade/market pricing and budget optimization.
* Game client modification.

---

## 2. Pluggable `CharacterSource` Interface (Auto-Refresh Seam)

All character ingestion goes through a single internal interface so v1 ships with **poe.ninja guided PoB-code import**, while future sources can be plugged in without modifying calculation, state, or Skill layers.

```ts
export type CharacterSourceKind = "poe_ninja_guided_code"; // future: "ggg_oauth" | "desktop_pob_bridge"

export interface CharacterShortcut {
  id: string;                 // local UUID
  label: string;              // user-facing name/label
  provider: "kakao" | "ggg" | "steam" | "unknown";
  sourceKind: CharacterSourceKind;
  characterPageUrl?: string;  // saved shortcut only; never scraped
  expectedClass?: string;
  expectedAscendancy?: string;
  league?: string;            // optional; only if user-supplied or export-verified
}

export interface SnapshotIngestResult {
  status: "updated" | "unchanged" | "rejected";
  xml?: string;               // canonical decoded XML (never returned raw to LLM)
  contentHash?: string;       // SHA-256 of canonical decoded XML
  sourceUpdatedAt: string | null; // null ("unknown") unless present in payload
  localReadAt: string;        // ISO-8601 UTC timestamp
  identityStatus: "export-verified" | "user-confirmed" | "mismatch" | "unknown";
  missingFields: string[];
  errorCode?: string;
  guidance?: string;
}

export interface CharacterSource {
  readonly kind: CharacterSourceKind;
  getRefreshInstructions(char: CharacterShortcut): {
    url?: string;
    steps: string[];
  };
  ingest(
    char: CharacterShortcut,
    input: { mode: "clipboard" | "file" | "inline"; path?: string; code?: string }
  ): Promise<SnapshotIngestResult>;
}
```

### v1 Implementation: `PoeNinjaGuidedCodeSource`

1. **Onboarding (first time):**
   * Explain that poe.ninja receives the OAuth grant (90-day indexing, public profile default) and link to [poe.ninja account](https://poe.ninja/ko/account) and [GGG application revocation](https://www.pathofexile.com/my-account/applications).
   * For Kakao players, instruct: sign in at [Kakao PoE](https://poe.kakaogames.com/) → click **English** → confirm the same global account → connect on poe.ninja in the same browser.
   * Save the character page URL locally as a shortcut (separate from the guide URL).
2. **Refresh flow (2 clicks on site):**
   * `poe2_open_character_page` opens the saved `characterPageUrl` in the system default browser (or returns the URL + steps if launching is disabled).
   * Player clicks **Refresh character** → checks last-import time → clicks **Copy PoB code**.
   * Player invokes refresh; MCP reads the clipboard **once** (`mode: "clipboard"`, default) or a local file (`mode: "file"`). Neither mode polls or sends raw code into model context.
   * `mode: "inline"` exists strictly as an opt-in fallback and must warn that pasting into chat exposes the text to the model.

---

## 3. Input Validation, Privacy & Snapshot Integrity

### 3.1 Decompression-Bomb Protection

Before any XML parsing:

1. **Raw input cap:** Reject payloads exceeding **512 KB** (`ERR_INPUT_TOO_LARGE`).
2. **Format normalize & decode:** Trim whitespace, validate base64url alphabet (optionally stripping URL-safe wrappers if verified in Gate 1), decode bytes (`ERR_INVALID_ENCODING`).
3. **Bounded zlib inflate:** Stream-inflate with a hard decompressed limit of **4 MB** and max compression ratio guard (e.g., 20:1 above 256 KB). Abort immediately on overflow (`ERR_DECOMPRESSION_LIMIT`).
4. **No payload echoing:** Never echo raw input, clipboard contents, or partial XML in errors, logs, or diagnostics.

### 3.2 Two-Tier Format & Identity Validation

| Tier | Check | Action on Failure |
| --- | --- | --- |
| **Tier 1 (Hard Reject)** | Corrupt/invalid XML, missing PoB root (`<PathOfBuilding>`), PoE1 format instead of PoE2, or `class`/`ascendancy` mismatch against active character slot (unless user explicitly switches or registers a new character). | Reject (`status: "rejected"`). Preserve previous `latest.xml` intact with its existing timestamp/age. |
| **Tier 2 (User Confirmation)** | Character name, account, or league absent from the PoB XML. | Accept structurally valid payload provisionally, return decoded `class`, `ascendancy`, `level`, and item/gem diff summary, and set `identityStatus: "user-confirmed"` (never claim automated match). |

### 3.3 Freshness & Content Hash

* Compute `contentHash = sha256(canonicalDecodedXml)`.
* Store `sourceUpdatedAt` (`null` / displayed as `알 수 없음` unless explicitly present in payload; **never** inferred from `localReadAt`).
* Store `localReadAt` separately.
* If `contentHash === previous.contentHash`:
  * Return `status: "unchanged"` (do **not** mark as freshly updated from server).
  * Provide actionable guidance distinguishing:
    1. *poe.ninja may not have fetched the in-game change yet* (check last-import time / cooldown), vs.
    2. *the previous PoB code was still on the clipboard*.
* On any failed refresh or decode error, preserve the prior snapshot and surface `stale: true` with its age (`localReadAt`).

### 3.4 Privacy & Logging Rules

* Never write raw PoB codes, account identifiers, cookies, tokens, or unredacted URLs to Git, logs, or diagnostic bundles.
* Clipboard reads are strictly synchronous, single-shot, and triggered only by explicit user command.

---

## 4. Shared Local State & Concurrency (Codex + Antigravity)

Both hosts share a single Windows state directory:

```text
%LOCALAPPDATA%\poe2-mcp\          (override via POE2_MCP_HOME for isolated tests)
├── state.json                    # schemaVersion, activeCharacterId, characters[], guides[], engine metadata
├── state.lock                    # OS-level exclusive lock file (bounded wait, e.g., 10s timeout)
├── snapshots\
│   └── <char_id>\
│       ├── latest.xml            # last accepted canonical XML (atomic temp+rename)
│       └── prev.xml              # previous snapshot for diff/rollback
├── engine\
│   ├── active.json               # { version, installedAt, subsetSha256, verified }
│   └── <version>\                # extracted PoB2 runtime subset (e.g., v0.28.0)
└── guides\
    └── <guide_hash>.json         # cached normalized guide payload
```

### Atomicity & Concurrency Rules

* **Locking:** Every mutating operation acquires an exclusive OS lock on `state.lock` (timeout → `ERR_STATE_LOCK_TIMEOUT`). Read-only calls acquire a shared lock or read atomically renamed files.
* **Atomic writes:** Write to `<target>.tmp.<pid>`, fsync, then rename over `<target>`.
* **Migrations:** When `schemaVersion` increases, copy `state.json` to `state.json.bak.<oldVersion>`, migrate on a temp copy, validate schema, then swap atomically.
* **Multi-host safety:** Switching between Codex and Antigravity preserves the active character, attached guide, snapshot hashes, and installed engine version.

---

## 5. Headless PoB2 v0.28.0 Worker & Opt-In Runtime Manager

### 5.1 Verified Baseline (from `concepts_brief.md` & `HANDOFF.md`)

* **Upstream tag:** `PathOfBuildingCommunity/PathOfBuilding-PoE2` `v0.28.0`
* **Portable ZIP SHA-256:** `c16c5187a75c4ebab14875ec69bd3e67941423b14cc9077f838d424d90a71d60`
* **Sizes:** Official ZIP `495,745,946` bytes (~496 MB) → extracted subset of `1,298` files totaling `41,636,090` bytes (~41.6 MB) (plus local re-zipped size measured at ~6.18 MB; **no official 6 MB distribution exists**).
* **Subset contents:** Portable Lua files excluding `TreeData/0_*`, plus `HeadlessWrapper.lua`, `_SimpleGraphic.def.lua`, `lua51.dll`, `lua-utf8.dll`, `z.dll`, `zlib1.dll`, `manifest.xml`, `LICENSE.md`, `help.txt`.
* **Known baseline anomaly:** Both full and reduced headless runs reported the same **12 missing node IDs** on synthetic inputs; tree coverage and desktop parity remain to be verified in Gate 2.

### 5.2 Opt-In Acquisition & Rollback

* Upstream binaries are **never committed to Git**.
* `poe2_engine_status` checks installed version vs. compatible tagged release and reports update availability.
* `poe2_engine_install` requires **`userApproved: true`** (refusal keeps existing version and flags incompatible snapshots):
  1. Download tagged official PoB2 portable ZIP directly from GitHub Releases into a staging temp directory.
  2. Verify SHA-256 digest against the pinned manifest hash (`ERR_ENGINE_HASH_MISMATCH`).
  3. Extract only the verified subset into `engine/<version>.staging\`.
  4. Run a smoke calculation self-test (synthetic baseline check) inside the staged runtime.
  5. Only on pass: rename to `engine/<version>\` and atomically update `engine/active.json`.
  6. On any failure: delete staging directory, preserve prior `engine/active.json` (automatic rollback).

### 5.3 Worker Execution & Simulation Isolation

* Spawn a local Lua 5.1/LuaJIT host process loading `lua51.dll` + `HeadlessWrapper.lua` with strict per-call timeout and memory bounds.
* **No mutation during simulation:** `poe2_simulate_change` loads `snapshots/<char_id>/latest.xml` into an isolated in-memory/temp copy, applies the hypothetical item/gem/passive change, calculates delta, and discards the copy.
* **Comparison validity rule:** Never present a single DPS delta as a gear upgrade if main skill, gem links, spirit reservations, or combat buffs differ between the character and guide. Withhold the single figure or report separately labeled scenarios (e.g., *with buff disabled* vs. *with buff enabled if sustainable*).

---

## 6. MCP Tool Surface (v1)

Small, composable tool set designed to keep model context tight and avoid exposing raw internals:

| Tool | Inputs | Key Outputs | Notable Errors |
| --- | --- | --- | --- |
| `poe2_engine_status` | none | `installedVersion`, `latestCompatible`, `activeReady`, `lastSelfTest`, `updateAvailable` | — |
| `poe2_engine_install` | `version`, `userApproved: boolean` | `installedVersion`, `selfTestPassed`, `rollbackKept` | `ERR_USER_APPROVAL_REQUIRED`, `ERR_ENGINE_HASH_MISMATCH`, `ERR_ENGINE_SELFTEST_FAILED` |
| `poe2_character_list` | none | `activeCharacterId`, `characters[]` (metadata, shortcut URL, last snapshot age) | — |
| `poe2_character_register` | `label`, `provider`, `characterPageUrl?`, `expectedClass?`, `league?` | `characterId`, `onboardingSteps` | `ERR_INVALID_URL` |
| `poe2_character_select` | `characterId` | `activeCharacterId` | `ERR_CHARACTER_NOT_FOUND` |
| `poe2_character_unlink` | `characterId` | `removed: true`, note that GGG OAuth revocation is separate | `ERR_CHARACTER_NOT_FOUND` |
| `poe2_open_character_page` | `characterId?` | `opened: boolean`, `url`, `refreshSteps[]` | `ERR_NO_CHARACTER_URL` |
| `poe2_import_pob_code` | `characterId?`, `mode: "clipboard" \| "file" \| "inline"`, `path?`, `code?` | `status` (`updated`/`unchanged`/`rejected`), `contentHash`, `sourceUpdatedAt`, `localReadAt`, `identityStatus`, `diffSummary`, `missingFields[]`, `guidance` | `ERR_INPUT_TOO_LARGE`, `ERR_INVALID_ENCODING`, `ERR_DECOMPRESSION_LIMIT`, `ERR_WRONG_GAME_OR_CLASS` |
| `poe2_get_build_summary` | `characterId?`, `sections?` | structured `items`, `skills`, `passives`, `offense`, `defense`, `config`, `freshness`, `missingFields[]` | `ERR_NO_SNAPSHOT`, `ERR_ENGINE_NOT_READY` |
| `poe2_simulate_change` | `characterId?`, `change` (`item`/`gem`/`passive`), `scenario?` | `baseline`, `after`, `delta`, `assumptions`, `warnings[]` | `ERR_UNALIGNED_CONFIG`, `ERR_ENGINE_NOT_READY` |
| `poe2_guide_attach` | `characterId?`, `url`, `variant?`, `stage?` | `guideId`, `normalizedMeta`, `availableStages[]`, `missingFields[]` | `ERR_GUIDE_UNSUPPORTED`, `ERR_GUIDE_FETCH_FAILED` |
| `poe2_guide_read` | `guideId?`, `stage?` | normalized guide stage (`requirements`, `items`, `gems`, `passives`, `assumptions`, `evidenceLinks[]`, `missingFields[]`) | `ERR_STAGE_NOT_FOUND` |
| `poe2_diagnostics` | none | sanitized report: `stage`, `timings`, `errorCodes`, `versions`, `engineReady` (zero raw payloads/IDs/links) | — |

### Normalized Guide Schema (v1)

Each guide reader (starting with PoB-backed guides + Mobalytics verification target) outputs a common JSON structure:

```json
{
  "guideId": "sha256-of-url-and-variant",
  "source": "pob_link | mobalytics",
  "patch": "string | unknown",
  "retrievedAt": "ISO-8601",
  "readerVersion": "string",
  "variants": ["string"],
  "stages": [
    {
      "id": "string",
      "label": "string",
      "levelRange": "string | unknown",
      "prerequisites": ["string"],
      "assumptions": ["string"],
      "missingFields": ["string"],
      "evidenceLinks": ["url"]
    }
  ]
}
```

---

## 7. Pre-Implementation Verification Gates

Per `HANDOFF.md`, execute these four gates before full plugin packaging:

1. **Gate 1 — Real PoE2 PoB Code Validation**
   * Capture/inspect a real poe.ninja PoE2 PoB code locally (never commit raw code).
   * Verify XML schema, missing fields (name/account/league/timestamp), and whether main skill, gem links, spirit reservations, and combat config are populated or defaulted.
   * Verify decompression-bomb rejection, PoE1/corrupt rejection, wrong-character rejection, and unchanged-code detection.
   * Swap one equipped item in game → refresh on poe.ninja → re-import → confirm diff detection.
2. **Gate 2 — Headless PoB2 Parity & Tree Coverage**
   * Investigate the 12 missing node IDs observed in PoB2 v0.28.0.
   * Compare real allocated-passive PoE2 builds in the reduced headless worker against desktop PoB2 v0.28.0 outputs (items, skills, passives, offense, defense, delta simulation) and record numeric tolerances.
3. **Gate 3 — Guide End-to-End**
   * Validate stage extraction, gear transition prerequisites, and config-aligned comparisons against the [Duelist leveling guide](https://mobalytics.gg/poe-2/builds/cyclone-duelist-build-leveling-starter).
   * Verify no misleading single DPS figure is emitted when buff/skill configs diverge.
4. **Gate 4 — Dual-Host Windows Packaging**
   * Test portable MCP/plugin manifests on both Codex and Antigravity.
   * Verify shared `%LOCALAPPDATA%\poe2-mcp\` locking under concurrent invocations, character switching, expired-session/failure recovery, and rollback on failed engine install.

---

## 8. Open Risks Tracked for Implementation

* **GGG OAuth policy change:** Monitor `https://www.pathofexile.com/developer/docs` periodically. If new OAuth app registration reopens, implement `GggOAuthSource` (`localhost` PKCE) behind the existing `CharacterSource` interface without altering downstream tools.
* **Engine redistribution licensing:** Before publishing any bundled binary subset, audit `LICENSE.md` and every DLL/data file separately from open-sourcing the plugin code itself.
* **Headless worker startup cost:** Benchmark cold vs. warm Lua worker invocations during Gate 2 to decide between per-call process vs. pooled idle worker.
