# POE2 Build Advisor Plugin — Detailed Design (v1 MVP)

* **Author:** SangBinSong
* **Date:** 2026-12-25
* **Status:** Revised Draft (Post-EGM Review; derived from [concepts_brief.md](concepts_brief.md) and [HANDOFF.md](HANDOFF.md))
* **Runtime:** Node.js 22 LTS (TypeScript, `@modelcontextprotocol/sdk`, `stdio` transport) + Out-of-Process Lua 5.1/LuaJIT Worker
* **Target Hosts:** Codex and Antigravity on Windows (Kakao PoE2 first; GGG/Steam in Post-v1)

---

## 1. Scope, Glossary & Architecture Overview (v1 MVP)

The plugin helps a Path of Exile 2 (PoE2) player attach a character and a build guide once, then ask what to upgrade next based on their current leveling/progression stage.

* **Zero hosted backend:** All parsing, storage, and PoB2 calculations run locally on Windows.
* **Zero plugin-held credentials:** No game passwords, `POESESSID` cookies, or OAuth tokens are requested or stored.
* **No desktop PoB2 assumption:** Uses a reduced headless PoB2 runtime subset extracted locally on opt-in approval.
* **No upstream PoB2 contributions:** Consumes tagged official releases read-only.

### 1.1 Glossary & References

* **PoB2:** [Path of Building for PoE2](https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2) — open-source desktop build calculator whose tagged headless runtime performs deterministic build math.
* **GGG:** Grinding Gear Games — developer of PoE2 and operator of the global account/OAuth ecosystem ([developer docs](https://www.pathofexile.com/developer/docs)).
* **Codex / Antigravity:** Target AI host environments on Windows supporting portable MCP servers and plugins ([Codex plugin docs](https://developers.openai.com/plugins/build/plugins), [Antigravity plugin docs](https://antigravity.google/docs/build-plugins/)).
* **`POESESSID`:** Path of Exile browser session cookie used for web authentication; never requested, read, or stored by this plugin.
* **Spirit reservations:** PoE2 persistent resource pool consumed by active auras, heralds, and persistent buffs.
* **Skill layer:** Host-side markdown instructions (`SKILL.md`) and prompt logic packaged alongside the MCP server that orchestrates user interactions, localization, and guide reasoning.

### 1.2 Layer Split

| Layer | Responsibility |
| --- | --- |
| **MCP Server (deterministic local engine)** | Character slot management, PoB-code & local `.build` ingestion/validation, content-addressed snapshot store & Win32 locking, opt-in PoB2 runtime acquisition, out-of-process Lua worker lifecycle, build summary & isolated batch delta simulation, sanitized diagnostics. |
| **Skill / Host AI (reasoning layer)** | Guided onboarding & Kakao-to-global transfer prompts, Korean/English localization, web guide reading (e.g., Mobalytics) & stage matching, prerequisite-aware upgrade ranking, explicit disclosure of `stale`, `missingFields`, `sourceUpdatedAt`, and model-exposed character fields. |

### 1.3 Explicitly Out of Scope (v1)

* Unattended/background account auto-refresh ([GGG OAuth](https://www.pathofexile.com/developer/docs) new app registration is paused; [poe.ninja API](https://poe.ninja/docs/api) excludes character/PoB endpoints).
* Direct Kakao website scraping or browser automation in distributed builds.
* Desktop PoB2 bridge integration (parked alternative; requires separate approval).
* MCP-side SPA/Cloudflare web scraping (e.g., Mobalytics DOM/JS parsing is out of scope for the deterministic MCP server; web guides are interpreted by the Skill / Host AI).
* Trade/market pricing and budget optimization.
* Game client modification.

---

## 2. Character Workflows & Guided Import

> **Design Note:** A polymorphic character-source interface was intentionally omitted. v1 has a single import mechanism, and baking manual clipboard/file inputs into an interface does not fit future OAuth or bridge sources. The true architectural seam for future sources (`ggg_oauth`, `desktop_pob_bridge`) is the content-addressed snapshot store (`snapshots\<char_id>\<sha256>.xml` + `state.json`).

### 2.1 Onboarding Paths

1. **Path A — Guided poe.ninja Import:**
   * Register a character slot via `poe2_character(action="register")` with `label`, `provider`, optional `characterPageUrl` (saved separately from `guideUrl`), `expectedClass?`, and `expectedAscendancy?`.
   * The Skill layer owns all user-facing instructions: explaining [poe.ninja](https://poe.ninja/ko/account) OAuth scope (90-day indexing, public profile default), [GGG application revocation](https://www.pathofexile.com/my-account/applications), and the [Kakao PoE](https://poe.kakaogames.com/) English transfer flow.
2. **Path B — Direct PoB Code (1-Step Entry):**
   * Players who already have a PoB code skip poe.ninja linking entirely.
   * Calling `poe2_import_pob(target="character", mode=...)` when no `characterId` is provided and no active slot exists auto-creates a local character slot (`provider: "unknown"`, no `characterPageUrl` required) and ingests the snapshot in a single step.

### 2.2 Refresh Flow & Deterministic Stale-Clipboard Disambiguation

1. **Optimistic Clipboard-First Option:** When the user triggers a refresh, the Skill may invoke `poe2_import_pob(target="character", mode="clipboard")` first; if the clipboard already holds a valid PoB2 code with a new `contentHash`, ingest completes in one turn without opening the browser.
2. **Guided Browser Refresh + 1-Way Clipboard Hash:**
   * `poe2_character(action="open_page")` computes an in-memory transient SHA-256 hash (`clipboardHashAtOpen`) of the current clipboard (never persisted, logged, or sent to the LLM) and opens the saved `characterPageUrl` in the system default browser.
   * The player clicks **Refresh character** on poe.ninja, checks the last-import time, and copies the PoB code.
   * When `poe2_import_pob(mode="clipboard")` runs next and sees `contentHash === previous.contentHash`, it compares the current clipboard SHA-256 against `clipboardHashAtOpen`:
     * If `currentClipboardHash === clipboardHashAtOpen`: return `unchangedReason: "clipboard_unchanged"` (the previous code is still on the clipboard).
     * If `currentClipboardHash !== clipboardHashAtOpen` (yet decoded XML hash matches): return `unchangedReason: "source_unchanged"` (poe.ninja has not picked up the in-game change yet; check cooldown/last-import time).
     * Otherwise (e.g., `open_page` was not called in this session): return `unchangedReason: "unknown"`.

### 2.3 Windows OS Integration & Security Boundaries

* **Browser Launch (`open_page`):** Enforce strict `https://` scheme and hostname allowlist (`poe.ninja`, `www.poe.ninja`). Reject all other schemes (`file://`, `javascript:`, UNC paths `\\...`) and shell metacharacters with `ERR_INVALID_URL`. Invoke the default browser via `execFile` / Win32 `ShellExecuteW` without shell interpolation (never `cmd /c start`).
* **Clipboard Read (`mode: "clipboard"`):** Synchronous, single-shot UTF-8 read via Win32 clipboard API or `powershell.exe -NoProfile -Command` reading `[System.Windows.Forms.Clipboard]::GetText()` triggered strictly by explicit user command. Never poll in the background. Immediately discard non-PoB content in memory without logging or echoing.
* **File Read (`mode: "file"`):** Validate path extension against `.txt`, `.xml`, `.pob` and check `fs.stat` size (`<= 512 KB`) before reading into memory. On any missing/unreadable/oversized file, return generic `ERR_FILE_READ_FAILED` without echoing contents or acting as a path-existence oracle.
* **Inline Fallback (`mode: "inline"`):** Opt-in fallback only; the Skill must warn the user beforehand that pasting a PoB code into chat exposes the raw text to the host model.

---

## 3. Input Validation, XML Security, Identity & Privacy

### 3.1 Decompression & XML Security

Before any XML parsing or state mutation:

1. **Raw input cap:** Reject inputs exceeding **512 KB** (`ERR_INPUT_TOO_LARGE`).
2. **Base64url normalization:** Trim surrounding whitespace, validate padded or unpadded base64url alphabet, and decode bytes (`ERR_INVALID_ENCODING`).
3. **Bounded streaming inflate:** Stream-inflate (RFC 1950 zlib; raw deflate fallback if verified in [Gate 1](#81-gate-1--real-poe2-pob-code-validation)) with a hard decompressed limit of **4 MB** (`ERR_DECOMPRESSION_LIMIT`). *Note: A compression-ratio heuristic (e.g., 20:1) is intentionally omitted to avoid false-rejecting verbose endgame PoB2 XML.*
4. **XXE & Entity Expansion Defense:** Configure the XML parser to forbid `<!DOCTYPE>`, DTDs, external entities (XXE), and entity expansion (Billion Laughs) (`ERR_INVALID_XML`).
5. **Canonicalization & Hash:** Define `canonicalDecodedXml` as UTF-8 decoded, trimmed, `\r\n` → `\n` normalized bytes. Compute `contentHash = sha256(canonicalDecodedXml)`.
6. **Zero Payload Echoing:** Never echo raw clipboard text, base64 strings, or partial XML in tool errors, logs, or diagnostics.

### 3.2 Two-Tier Format & Identity Validation

| Tier | Check | Action on Failure / Ambiguity |
| --- | --- | --- |
| **Tier 1 (Hard Reject)** | Invalid XML, missing PoB root, PoE1-instead-of-PoE2 format (**confirmed in [Gate 1](#81-gate-1--real-poe2-pob-code-validation):** PoE2 exports use `<PathOfBuilding2>` root tag rather than `<PathOfBuilding>`), or `class`/`ascendancy` mismatch against active slot (unless `confirmMismatch: true`). | Return `status: "rejected"` (`ERR_WRONG_GAME_OR_CLASS` or `ERR_INVALID_XML`). Active snapshot remains untouched. |
| **Tier 2 (Pending Confirmation)** | Structurally valid PoE2 XML, but character name, account, or league are absent from the payload (**confirmed absent** in Gate 1 poe.ninja PoE2 export). | Write `<sha256>.xml` to the content-addressed store and record `pendingSnapshot` in `state.json` **without** replacing `activeSnapshotHash`. Return `status: "pending_confirmation"`, `identityStatus: "unconfirmed"`, `pendingHash`, decoded `class`/`ascendancy`/`level`, and `diffSummary`. Only when the user confirms via `poe2_import_pob(confirmHash=pendingHash)` does MCP promote `activeSnapshotHash = pendingHash` and set `identityStatus: "user-confirmed"`. |

### 3.3 Freshness, Staleness & Privacy Redaction

* `sourceUpdatedAt: string | null`: Set to `null` unless explicitly present in the decoded payload. **Never** infer `sourceUpdatedAt` from `localReadAt`. The Skill layer handles localized presentation (e.g., Korean/English display for `null`).
* `localReadAt: string`: ISO-8601 UTC timestamp of the local ingest.
* `stale: boolean`: Set to `true` on `activeSnapshot` if a subsequent refresh attempt failed or was rejected, preserving the prior valid snapshot and its age.
* **LLM Context Redaction:** Strip account names, character names, and untrusted custom free-text notes from `poe2_get_build_summary` outputs before returning to the host model. The Skill must disclose to the user which structured build fields (class, level, items, gems, passives, stats) are sent to the host model.

---

## 4. Shared Local State, Windows Locking & Data Schemas

### 4.1 Directory Layout

Both Codex and Antigravity share a single Windows state directory:

```text
%LOCALAPPDATA%\poe2-mcp\          (override via POE2_MCP_HOME for isolated tests)
├── state.json                    # schemaVersion: 1, activeCharacterId, characters[]
├── state.lock                    # Win32 LockFileEx lock for state.json & snapshot pointers
├── engine.lock                   # Win32 LockFileEx lock isolating long-running engine installs
├── snapshots\
│   └── <char_id>\
│       └── <sha256>.xml          # immutable content-addressed canonical XML
├── engine\
│   ├── active.json               # active engine version, subsetSha256, lastSelfTest
│   └── <version>\                # extracted PoB2 runtime subset (e.g., v0.28.0)
└── diagnostics.jsonl             # rolling sanitized ring buffer (max 200 entries)
```

### 4.2 Windows Concurrency & Atomic Commit Rules

* **Win32 `LockFileEx`:** Use OS-level `LockFileEx` on `state.lock` (shared lock for read-only calls, exclusive lock for state mutations; bounded 10s timeout with 50ms jittered backoff → `ERR_STATE_LOCK_TIMEOUT`). Never use `O_EXCL` lockfile-existence checks, which leak stale locks on process crash.
* **Separated `engine.lock`:** `poe2_engine(action="install")` holds `engine.lock` during download, extraction, and self-test so concurrent character reads/imports are not blocked. `state.lock` is acquired only for the sub-millisecond `engine/active.json` pointer swap.
* **Atomic Writes & AV Retry:** Write to `<target>.tmp.<pid>.<uuid>`, `fsync`, then `MoveFileExW` / rename over `<target>` with a transient-error retry backoff (5 retries, 20–200ms) to handle Windows Defender / AV scanner file handles.
* **Single Atomic Commit Point:** Write immutable `snapshots\<char_id>\<sha256>.xml` first, compute in-memory diff against the current `activeSnapshotHash` file, then atomically update `state.json`. Unreferenced `<sha256>.xml` files beyond the last 5 snapshots per character and unreferenced old `engine\<old_version>\` directories are pruned lazily on server startup (avoiding Windows loaded-DLL delete failures while another host is running).
* **Schema Version:** `schemaVersion: 1`. Fail cleanly with `ERR_UNSUPPORTED_STATE_VERSION` on unknown future versions rather than shipping speculative v2 migration code in v1.

### 4.3 Formal State Schemas (TypeScript)

```ts
export interface SnapshotMeta {
  contentHash: string;          // SHA-256 of canonicalDecodedXml
  sourceUpdatedAt: string | null;
  localReadAt: string;          // ISO-8601 UTC
  identityStatus: "export-verified" | "user-confirmed" | "unconfirmed";
  missingFields: string[];
  class: string;
  ascendancy?: string;
  level: number;
}

export interface GuideRef {
  guideId: string;              // SHA-256 of url (+ variant)
  url: string;
  kind: "pob_link" | "local_build_json" | "web_url_only";
  attachedAt: string;           // ISO-8601 UTC
  snapshotHash?: string;        // present only for PoB-backed guides
  variant?: string;
  lastConfirmedStage?: string;
}

export interface CharacterRecord {
  id: string;                   // local UUID
  label: string;
  provider: "kakao" | "ggg" | "steam" | "unknown";
  characterPageUrl?: string;    // saved shortcut only; never scraped
  expectedClass?: string;
  expectedAscendancy?: string;
  league?: string;
  activeSnapshot?: SnapshotMeta;
  pendingSnapshot?: SnapshotMeta;
  stale: boolean;               // true if last refresh attempt failed
  lastRefreshError?: string;    // sanitized errorCode only
  guide?: GuideRef;
}

export interface StateFile {
  schemaVersion: 1;
  activeCharacterId: string | null;
  characters: CharacterRecord[];
}

export interface EngineActiveFile {
  schemaVersion: 1;
  version: string;              // e.g., "v0.28.0"
  installedAt: string;          // ISO-8601 UTC
  subsetSha256: string;         // SHA-256 over sorted (relativePath + fileSha256)
  lastSelfTest: {
    passed: boolean;
    ranAt: string;
    missingNodeCount: number;
  };
}
```

---

## 5. Headless PoB2 v0.28.0 Runtime, Opt-In Installer & Warm Lua Worker

### 5.1 Verified Baseline & Bundled Engine Manifest

* **Upstream tag:** [PathOfBuilding-PoE2 v0.28.0](https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/releases/tag/v0.28.0)
* **Portable ZIP SHA-256:** `c16c5187a75c4ebab14875ec69bd3e67941423b14cc9077f838d424d90a71d60` (`495,745,946` bytes)
* **Extracted Subset:** `1,298` files totaling `41,636,090` bytes (~41.6 MB; local re-zipped size ~6.18 MB; **no official 6 MB distribution exists**).
* **Bundled `engine-manifest.json`:** Shipped inside the plugin package (zero hosted backend required for version discovery). Pins:
  1. The tagged Portable ZIP URL and full-ZIP SHA-256.
  2. The exact 1,298-entry allowlist (portable Lua files excluding `TreeData/0_*`, which holds legacy/unused tree data, plus `lua51.dll`, `lua-utf8.dll`, `z.dll`, `zlib1.dll`, `manifest.xml`, `LICENSE.md`, `help.txt`) with per-file SHA-256 digests and `subsetSha256`.
  3. The two separate tagged GitHub raw source files **confirmed absent from the Portable ZIP** in Gate 2 (`hasHeadlessWrapper=0`, `hasSimpleGraphic=0` out of `2,142` entries):
     * [`src/HeadlessWrapper.lua`](https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/blob/v0.28.0/src/HeadlessWrapper.lua): `2,494` bytes, SHA-256 `c23402983ee99e683108f3da7182a67837fd76bf3594ae5cb91906ce691e16ad`
     * [`src/_SimpleGraphic.def.lua`](https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/blob/v0.28.0/src/_SimpleGraphic.def.lua): `13,495` bytes, SHA-256 `2466cf30b4ebd7633a499374aacba812dc8093c679c6158e47fa8e023e5957fe`
* **Known baseline anomaly (resolved in Gate 2):** The **12 missing node IDs** (`24665, 63710, 35715, 28429, 26353, 950, 53403, 50198, 10889, 51916, 54579, 16732`) are dangling `connections` references inside upstream `TreeData/1_0/tree.lua` itself (logged by `Classes/PassiveTree.lua`), completely independent of excluding `TreeData/0_*` (`450` entries).

### 5.2 Opt-In Acquisition, HTTP `Range` Partial Extraction & Rollback

* Upstream binaries are **never committed to Git**.
* `poe2_engine(action="install")` installs the single manifest-pinned compatible version (no LLM-supplied `version` parameter).
* **Threat boundary:** Passing `userApproved: true` is a UX guardrail only; indirect prompt injection from web content could attempt to set it. Therefore, Codex and Antigravity plugin manifests must declare `poe2_engine(action="install")` as a **side-effecting tool requiring host-level user confirmation**.
* **Async / Progress Safety:** Acquire `engine.lock`, emit MCP `notifications/progress` updates, and allow `poe2_engine(action="status")` to report active install progress so host tool-call timeouts (30–120s) do not leave broken state. Prune orphaned `*.staging` directories on server startup.
* **Install Pipeline:**
  1. **HTTP `Range` Selective ZIP Extraction (with Full-ZIP Fallback):** Fetch the ZIP End-of-Central-Directory + Central Directory (~64 KB) via HTTP `Range` from GitHub Releases, coalesce byte ranges for only the 1,296 ZIP entries (verified in Gate 2: **9 HTTP `Range` requests, `6,365,132` bytes total downloaded vs. `495,745,946` full ZIP = `98.72%` bandwidth saved**), enforce zip-slip path sanitization, and verify every extracted file's SHA-256 against `engine-manifest.json`. If the CDN rejects `Range` requests, fall back automatically to downloading the full ~496 MB ZIP, verifying its full-ZIP SHA-256, and extracting the 1,296 entries.
  2. **Fetch Wrapper Scripts:** Download `HeadlessWrapper.lua` and `_SimpleGraphic.def.lua` from their pinned tagged URLs and verify their individual SHA-256 digests (`ERR_ENGINE_HASH_MISMATCH`).
  3. **Staged Self-Test:** Extract into `engine\<version>.staging\`. Run the deterministic smoke test (synthetic Master at Arms: lvl 20/40 life = `278`/`518`; `+50 life` Iron Ring = `568`; Shortsword `10%` → `100%` increased physical damage Charged Slash TotalDPS = `3.657436` → `6.400513` within `1e-5` tolerance) (`ERR_ENGINE_SELFTEST_FAILED`).
  4. **Atomic Activation & Rollback:** Acquire `state.lock` briefly, rename staging to `engine\<version>\`, and atomically update `engine\active.json`. On any failure, delete staging and preserve prior `engine\active.json`.

### 5.3 Out-of-Process Warm Lua Worker, IPC & Sandboxing

* **Host Executable:** Spawn a dedicated out-of-process Lua 5.1/LuaJIT runner (`luajit.exe` or minimal Win32 `lua-host.exe` loading `lua51.dll`) — **never** load `lua51.dll` in-process inside Node.js so a Lua segfault or OOM cannot crash the MCP server.
* **IPC Protocol & Lua Bootstrap Contract (Gate 2 verified):** Length-delimited or NDJSON request/response over `stdin`/`stdout` (UTF-8) using a bundled pure-Lua JSON codec. The host must set Win32 `cwd` to `engine\<version>\` and execute the following bootstrap before `dofile("HeadlessWrapper.lua")`:
  * Set `_G.arg = _G.arg or {}` (required by `Modules/Main.lua:64`; omitting it triggers an Init error).
  * Prepend `./?.lua;./lua/?.lua;./lua/?/init.lua;` to `package.path` and `./?.dll;` to `package.cpath`.
  * Stub `io.read = function() return "" end` so `HeadlessWrapper.lua` never blocks on `promptMsg`.
  * After each `loadBuildFromXML(xml, name)` call, force recalculation via `build.buildFlag = true; runCallback("OnFrame"); build.calcsTab:BuildOutput()`.
* **Windows Process Isolation & Lua Sandbox:**
  * Attach the worker to a **Windows Job Object** with `JOB_OBJECT_LIMIT_PROCESS_MEMORY` (512 MB hard cap) and `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (prevents orphan processes if Node exits).
  * Enforce wall-clock timeouts from Node: `15s` for summary, `30s` for batch simulation (`ERR_WORKER_TIMEOUT`).
  * In the Lua bootstrap, nil out `os.execute`, `io.popen`, and `package.loadlib` before loading any untrusted XML (verified in Gate 2: calculation outputs remain identical).
* **Warm Base-Image Worker + Batch Simulation:**
  * Keep a single idle-TTL worker (5-minute idle timeout) that loads static PoB2 game data once (`~2.06s` cold start measured in Gate 2), and resets only the build context per call (`loadBuildFromXML` on an isolated copy, **`~18.4 ms` warm average** measured in Gate 2).
  * Automatically recycle the worker after `50` calls, RSS > `384 MB`, or any timeout/error.
  * *Gate 2 Verification:* Alternating synthetic builds and a real poe.ninja PoB2 build in the same Lua VM showed **zero global-state leakage** (`LEAK_DETECTED = false`).
* **Dual-Labeled Scenario Output & Mod-Drop Detection:**
  * Never block a calculable simulation with an unaligned-config error. When main skill, gem links, spirit reservations, or combat buffs diverge from an attached PoB-backed guide, compute and return **both** `currentConfigDelta` (under the player's active config) and `guideAlignedConfigDelta` (under the guide's config, listing unmet buff/spirit prerequisites) in the same response.
  * Inspect PoB2's parsed mod output during item simulation and populate `unparsedModLines[]` whenever PoB2 silently ignores an unrecognized mod line.

---

## 6. MCP Tool Surface (5 Tools), Contracts & Error Envelope

### 6.1 Tool Summary Table

| Tool | Inputs | Key Outputs | Notable Errors |
| --- | --- | --- | --- |
| `poe2_character` | `action: "list" \| "register" \| "select" \| "unlink" \| "open_page" \| "set_guide" \| "unlink_guide"`, `characterId?`, `label?`, `provider?`, `characterPageUrl?`, `expectedClass?`, `expectedAscendancy?`, `league?`, `guideUrl?`, `guideVariant?` | `activeCharacterId`, `characters[]` (with `stale`, `activeSnapshot` summary, `guide`), `opened?`, `url?` | `ERR_INVALID_URL`, `ERR_CHARACTER_NOT_FOUND`, `ERR_NO_CHARACTER_URL`, `ERR_NO_ACTIVE_CHARACTER`, `ERR_STATE_LOCK_TIMEOUT` |
| `poe2_engine` | `action: "status" \| "install" \| "diagnostics"`, `userApproved?: boolean` | `installedVersion`, `latestCompatible`, `activeReady`, `installProgress?`, `lastSelfTest?`, `diagnostics?` | `ERR_USER_APPROVAL_REQUIRED`, `ERR_ENGINE_HASH_MISMATCH`, `ERR_ENGINE_SELFTEST_FAILED`, `ERR_NETWORK_FAILED` |
| `poe2_import_pob` | `target: "character" \| "guide"`, `characterId?`, `mode?: "clipboard" \| "file" \| "inline"`, `path?`, `code?`, `confirmHash?`, `confirmMismatch?: boolean` | `ImportPobResult` (`status`, `contentHash`, `unchangedReason?`, `sourceUpdatedAt`, `localReadAt`, `identityStatus`, `pendingHash?`, `diffSummary?`, `missingFields[]`) | `ERR_CLIPBOARD_EMPTY`, `ERR_FILE_READ_FAILED`, `ERR_INPUT_TOO_LARGE`, `ERR_INVALID_ENCODING`, `ERR_DECOMPRESSION_LIMIT`, `ERR_INVALID_XML`, `ERR_WRONG_GAME_OR_CLASS` |
| `poe2_get_build_summary` | `target: "character" \| "guide"`, `characterId?`, `sections?: BuildSection[]` | `BuildSummaryResult` (redacted `items`, `skills`, `passives`, `offense`, `defense`, `config`, `freshness`, `missingFields[]`) | `ERR_NO_ACTIVE_CHARACTER`, `ERR_NO_SNAPSHOT`, `ERR_ENGINE_NOT_READY`, `ERR_WORKER_TIMEOUT` |
| `poe2_simulate_change` | `characterId?`, `changes: SimChange[]` (max 10), `compareGuide?: boolean` | `results: SimCandidateResult[]` (`currentConfigDelta`, `guideAlignedConfigDelta?`, `unparsedModLines[]`, `warnings[]`) | `ERR_NO_ACTIVE_CHARACTER`, `ERR_NO_SNAPSHOT`, `ERR_ENGINE_NOT_READY`, `ERR_WORKER_TIMEOUT` |

* **`poe2_character(action="unlink")` Semantics:** Deletes `snapshots\<char_id>\` recursively, removes the character entry from `state.json`, and reassigns `activeCharacterId` to the next remaining character or `null`. Never revokes external GGG OAuth grants (the Skill reminds the user).
* **`poe2_character(action="set_guide")` Boundary:** Stores the `guideUrl` and `guideVariant` on the character record. If the URL is a supported PoB link host (e.g., `pobb.in`) or a local `.build` file, MCP fetches/imports it deterministically with strict SSRF protection (`https://` allowlist, DNS-resolved IP filter blocking loopback/RFC1918/link-local, redirect re-validation, `5 MB` cap, `15s` timeout). For web guides (e.g., Mobalytics), MCP stores `kind: "web_url_only"` and the Skill / Host AI reads and interprets the page.

### 6.2 Concrete Tool I/O Contracts (TypeScript)

```ts
export type BuildSection = "items" | "skills" | "passives" | "offense" | "defense" | "config";

export interface ImportPobResult {
  status: "updated" | "unchanged" | "pending_confirmation" | "rejected";
  characterId: string;
  contentHash?: string;
  pendingHash?: string;
  unchangedReason?: "clipboard_unchanged" | "source_unchanged" | "unknown";
  sourceUpdatedAt: string | null;
  localReadAt: string;
  identityStatus: "export-verified" | "user-confirmed" | "unconfirmed" | "mismatch";
  stale: boolean;
  diffSummary?: {
    levelDelta?: number;
    changedSlots: string[];
    gemChangesCount: number;
    passivePointsDelta?: number;
  };
  missingFields: string[];
}

export interface BuildSummaryResult {
  target: "character" | "guide";
  freshness: {
    sourceUpdatedAt: string | null;
    localReadAt: string;
    stale: boolean;
    identityStatus: "export-verified" | "user-confirmed" | "unconfirmed";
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
      // Passive/gem mutations gated behind Gate 2 parity verification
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
```

### 6.3 Standard Error Envelope & Error Code Catalog

All tool errors return MCP `isError: true` with a structured JSON payload (never raw payloads, file contents, or unredacted URLs):

```ts
export interface McpErrorEnvelope {
  errorCode: string;
  message: string;
  retryable: boolean;
  stale?: boolean;
  guidanceKey?: string;
}
```

* **State & Concurrency:** `ERR_STATE_LOCK_TIMEOUT`, `ERR_UNSUPPORTED_STATE_VERSION`, `ERR_CHARACTER_NOT_FOUND`, `ERR_NO_ACTIVE_CHARACTER`, `ERR_NO_CHARACTER_URL`, `ERR_NO_SNAPSHOT`.
* **Input & Validation:** `ERR_INVALID_URL`, `ERR_CLIPBOARD_EMPTY`, `ERR_FILE_READ_FAILED`, `ERR_INPUT_TOO_LARGE`, `ERR_INVALID_ENCODING`, `ERR_DECOMPRESSION_LIMIT`, `ERR_INVALID_XML`, `ERR_WRONG_GAME_OR_CLASS`.
* **Engine & Worker:** `ERR_USER_APPROVAL_REQUIRED`, `ERR_ENGINE_NOT_READY`, `ERR_ENGINE_HASH_MISMATCH`, `ERR_ENGINE_SELFTEST_FAILED`, `ERR_WORKER_TIMEOUT`, `ERR_NETWORK_FAILED`.
* **Guide:** `ERR_GUIDE_UNSUPPORTED`, `ERR_GUIDE_FETCH_FAILED`.

---

## 7. Skill Layer & Dual-Host Windows Packaging (Codex + Antigravity)

### 7.1 Packaging Layout

```text
poe2-mcp-plugin/
├── package.json
├── dist/
│   ├── server.js                 # Node.js 22 LTS MCP server (stdio)
│   └── engine-manifest.json      # Pinned PoB2 v0.28.0 URLs + SHA-256 map
├── lua-host/
│   └── lua-host.exe              # Out-of-process Win32 runner loading lua51.dll
├── skills/
│   └── poe2-advisor/
│       └── SKILL.md              # Onboarding, refresh, web-guide & localization logic
└── manifests/
    ├── codex-plugin.json         # Marks engine install & clipboard read as confirmable
    └── antigravity-plugin.json   # Marks engine install & clipboard read as confirmable
```

### 7.2 Skill Responsibilities & End-to-End Orchestration

1. **Onboarding & Kakao Transfer:** Guide Kakao players through [Kakao PoE](https://poe.kakaogames.com/) → **English** → global account check → [poe.ninja](https://poe.ninja/ko/account) OAuth (explaining 90-day indexing, public default, and [GGG revocation](https://www.pathofexile.com/my-account/applications)). Once linked and public, re-login is not required to view or copy from the saved `characterPageUrl`.
2. **Host Visible Browser Assisted Refresh (Optional):** When the host provides a visible browser tool, the Skill may open the saved `characterPageUrl`, click the PoB copy button once the page is visibly loaded, and invoke `poe2_import_pob(mode="clipboard")`. If any Cloudflare challenge, CAPTCHA, or login prompt appears, the Skill must stop immediately and ask the user to complete it directly in the visible browser—never attempt to bypass or solve it.
3. **Tier 2 Confirmation Loop:** When `poe2_import_pob` returns `status: "pending_confirmation"`, present the decoded class, ascendancy, level, and `diffSummary` to the user and call `poe2_import_pob(confirmHash=pendingHash)` only after explicit user confirmation.
4. **Web Guide Interpretation & Stage Matching:** For web-based guides (e.g., Mobalytics), the Skill / Host AI reads the guide page, identifies leveling stages and prerequisites, matches them to the character's `poe2_get_build_summary`, and passes concrete candidate items (or embedded PoB codes) to `poe2_simulate_change`.
5. **Transparency & Localization:** Present all advice in the user's language (Korean/English), explicitly surface `stale: true`, `missingFields[]`, `sourceUpdatedAt === null` (as unknown), `unparsedModLines[]`, and disclose which structured build fields are sent to the host model.

---

## 8. Pre-Implementation Verification Gates

### 8.1 Gate 1 — Real PoE2 PoB Code Validation

* Capture/inspect a real poe.ninja PoE2 PoB code locally (never commit raw codes).
* Verify XML schema, PoE2-vs-PoE1 XML discriminator, missing fields (name/account/league/timestamp), and whether main skill, gem links, spirit reservations, and combat config are populated or defaulted.
* Verify decompression-bomb rejection (4 MB cap), XXE rejection, PoE1/corrupt rejection, Tier 2 `pending_confirmation` flow, and `clipboard_unchanged` vs. `source_unchanged` disambiguation.
* Swap one equipped item in game → refresh on poe.ninja → re-import → confirm diff detection.

### 8.2 Gate 2 — Headless PoB2 Parity, Tree Coverage & Warm Worker Leak Check

* Investigate the 12 missing node IDs observed in PoB2 v0.28.0.
* Compare real allocated-passive PoE2 builds in the out-of-process Lua worker against desktop PoB2 v0.28.0 outputs (items, skills, passives, offense, defense, item-swap delta simulation) and record numeric tolerances.
* Verify zero leaked Lua globals across repeated `loadBuildFromXML` calls in the warm worker (if leaks occur, switch default to per-call process spawn).

### 8.3 Gate 3 — Guide End-to-End (PoB-Backed + Mobalytics via Skill)

* Validate stage extraction, gear transition prerequisites, and dual-labeled scenario comparison against the [Duelist leveling guide](https://mobalytics.gg/poe-2/builds/cyclone-duelist-build-leveling-starter) (Skill reads web stages; MCP handles any embedded PoB links and item-swap simulations).
* Verify no misleading single DPS figure is emitted when buff/skill configs diverge.

### 8.4 Gate 4 — Dual-Host Windows Packaging & Concurrency

* Test portable Node.js MCP + Skill manifests on both Codex and Antigravity on Windows.
* Verify shared `%LOCALAPPDATA%\poe2-mcp\` Win32 `LockFileEx` locking under concurrent invocations, character switching, `pending_confirmation` & failure recovery, and rollback on failed engine install.

---

## 9. Open Risks Tracked for Implementation

* **GGG OAuth policy change:** Monitor [GGG developer docs](https://www.pathofexile.com/developer/docs) periodically. If new OAuth app registration reopens, add `poe2_oauth_sync` feeding the same content-addressed snapshot store without altering calculation or Skill layers.
* **Engine redistribution licensing:** Before publishing any bundled binary subset or `lua-host.exe`, audit `LICENSE.md` and every DLL/data file separately from open-sourcing the plugin code itself.
* **Warm-worker state isolation:** If Gate 2 reveals global state contamination across `loadBuildFromXML` calls, fall back to per-call Lua worker spawning (already supported by the Job Object runner).
* **GitHub CDN `Range` support:** If GitHub Releases CDN behavior changes or blocks `Range` requests, `poe2_engine(action="install")` automatically falls back to the full ~496 MB ZIP download.
