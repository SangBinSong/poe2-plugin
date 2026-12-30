# PoE2 Build Advisor (`poe2-mcp`)

Windows local MCP server (`stdio`) and skill (`poe2-advisor`) for Path of Exile 2 build guidance on Codex and Antigravity.

Windows 환경의 Codex 및 Antigravity에서 동작하는 Path of Exile 2 로컬 전용 MCP 서버(`poe2-mcp`)와 스킬(`poe2-advisor`)입니다.

---

## Setup & Build / 설치 및 빌드

Requires Node.js 22 LTS on Windows.

```powershell
volta install node@22
npm install
npm run build
npm test
```

- **MCP Entrypoint (`stdio`):** `node dist/src/server.js`
- **Plugin Layout (Antigravity & Codex):** Root [plugin.json](plugin.json), [mcp_config.json](mcp_config.json) (Antigravity), [.mcp.json](.mcp.json) & [.codex-plugin/plugin.json](.codex-plugin/plugin.json) (Codex), plus detailed host annotations in [manifests/codex-plugin.json](manifests/codex-plugin.json) and [manifests/antigravity-plugin.json](manifests/antigravity-plugin.json).

### Windows Codex CLI Setup / Windows Codex CLI 설정

Register the built `stdio` server with Codex (using Volta or an absolute `node.exe` path):

```powershell
codex mcp add poe2-mcp -- "C:\Program Files\Volta\volta.exe" run node "<repo-path>/dist/src/server.js"
```

Because Codex filters Windows MCP subprocess environment variables, add `env_vars` and timeouts under `[mcp_servers.poe2-mcp]` in `%USERPROFILE%\.codex\config.toml` so Volta, `%LOCALAPPDATA%\poe2-mcp`, and the PowerShell Lua worker resolve cleanly:

```toml
env_vars = ["LOCALAPPDATA", "APPDATA", "USERPROFILE", "PATH", "PATHEXT", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP", "VOLTA_HOME", "POE2_MCP_HOME"]
startup_timeout_sec = 30
tool_timeout_sec = 180
```

Verify registration and skill discovery:

```powershell
codex mcp list
codex mcp get poe2-mcp
```

- **Global Codex skill path (Windows):** `%USERPROFILE%\.agents\skills\poe2-advisor\SKILL.md` (copy [skills/poe2-advisor/SKILL.md](skills/poe2-advisor/SKILL.md) there for cross-repo discovery).

---

## 6-Tool MCP Surface / MCP 도구 구성

| Tool | Purpose (EN / KO) |
| --- | --- |
| `poe2_build_profile` | Fast local context gate (`get_context`), canonical build profile CRUD (`set`), 24h web-guide freshness tracking (`mark_checked`), and atomic mid-leveling transition lifecycle (`set_transition`, `commit_transition`, `cancel_transition`). / 빠른 로컬 컨텍스트 게이트(`get_context`), 정규 빌드 프로필(`set`), 웹 공략 24시간 신선도 관리(`mark_checked`), 빌드 전환 라이프사이클(`set_transition`, `commit_transition`, `cancel_transition`) |
| `poe2_character` | Manage character slots (`list`, `register`, `select`, `unlink`), open saved `poe.ninja` shortcuts (`open_page`), enforce the 1-minute refresh cooldown (`record_refresh`), attach/unlink build guides (`set_guide`, `unlink_guide`), track stage (`set_guide_stage`, canonical on `buildProfile.stage` when set), and clear working patches (`clear_working_patch`). / 캐릭터 슬롯, `poe.ninja` 바로가기, 1분 새로고침 쿨다운(`record_refresh`), 가이드 URL·진행 단계(`set_guide_stage`) 및 임시 패치 초기화(`clear_working_patch`) 관리 |
| `poe2_engine` | Inspect headless PoB2 `v0.28.0` runtime `status`, run opt-in `install` (host-confirmable side effect), and read sanitized `diagnostics`. / PoB2 `v0.28.0` 헤드리스 런타임 상태 확인, 옵트인 설치(호스트 확인 필요) 및 정제된 진단 로그 조회 |
| `poe2_import_pob` | Decode and validate PoB2 codes via `clipboard` (default, host-confirmable), local `file`, or opt-in `inline`, and promote Tier 2 snapshots via `confirmHash`. / 클립보드(기본)·로컬 파일·인라인(옵트인) PoB2 코드 디코딩/검증 및 Tier 2 스냅샷 확정 |
| `poe2_get_build_summary` | Return structured, PII-redacted build summaries (`items`, `skills`, `passives`, `offense`, `defense`, `attributes`, `config`, `presets`) with guide presets (`itemSetId`, `skillSetId`, `specIndex`), `compareGuidePassives`, working patch support, and freshness metadata (`sourceUpdatedAt`, `localReadAt`, `stale`). / 개인정보 제거 구조화 빌드 요약(공격·방어·속성·패시브 확장), 가이드 프리셋, 패시브 비교(`compareGuidePassives`), 임시 패치 및 신선도 메타데이터 반환 |
| `poe2_simulate_change` | Run isolated batch delta simulations (up to 10 candidates) supporting `item_swap` (with `clipboard` source), `passive_delta`, `skill_change`, `config_change`, `composite`, and `applyAsWorkingPatch`. / `item_swap`(클립보드 소스 포함)·`passive_delta`·`skill_change`·`config_change`·`composite` 및 `applyAsWorkingPatch`를 지원하는 최대 10개 후보 격리 배치 시뮬레이션 |

---

## Privacy & Local-Only Architecture / 프라이버시 및 로컬 전용 아키텍처

- **Zero Credentials (자격 증명 미보관):** Never requests, reads, or stores game passwords, `POESESSID` cookies, or OAuth tokens.
- **Local Shared State (로컬 공유 상태):** All snapshots, character slots, canonical `buildProfile`/`transitionTarget` (`state.json` `schemaVersion: 2`), and runtime files are stored locally under `%LOCALAPPDATA%\poe2-mcp\` (overridable via `POE2_MCP_HOME`), shared safely between Codex and Antigravity. `schemaVersion: 1` files are rejected cleanly with `ERR_UNSUPPORTED_STATE_VERSION`.
- **24-Hour Web-Guide Freshness (웹 공략 24시간 신선도):** `poe2_build_profile(action="get_context")` deterministically checks `sourceCheckedAt` against a 24-hour TTL for `guideUrl`-backed profiles only (self-made builds never go stale on time). Web reads stay in the host AI; on fetch failures (e.g., Cloudflare/offline), `mark_checked(status="failed")` records the error and falls back to the cached profile with a 1-line warning. / `guideUrl` 기반 프로필에만 24시간 TTL을 적용하며, 웹 확인 실패 시 캐시된 프로필과 1줄 경고로 폴백합니다.
- **Raw PoB Codes Out of Model Context (원본 PoB 코드 격리):** `poe2_import_pob(mode="clipboard")` (default) and `mode="file"` process raw PoB codes locally without sending raw strings to the LLM, and `poe2_get_build_summary` strips account names, character names, and free-text notes.

---

## `poe.ninja` Refresh Workflow / `poe.ninja` 새로고침 안내

- **Cached Public Read vs. Immediate Refresh (공개 캐시 조회 vs 즉시 새로고침):** Viewing a public `characterPageUrl` does not require login, but `poe.ninja` background crawls update only every few hours (`Last fetched`). For an immediate refresh after in-game gear/gem/passive swaps, change zones (or return to character select) in PoE2 and click manual **Refresh** on your logged-in `poe.ninja` Account / character list page (`https://poe.ninja/poe2/account`). / 공개 캐릭터 페이지 조회는 로그인이 필요 없지만 자동 크롤링은 수 시간 간격으로 갱신됩니다. 즉시 반영하려면 게임 내에서 지역 이동(또는 캐릭터 선택 화면 복귀) 후 로그인된 `poe.ninja` 계정/캐릭터 목록에서 수동 **Refresh**를 실행하세요.
- **1-Minute Refresh Cooldown (1분 새로고침 쿨다운 강제):** To avoid repeated traffic to `poe.ninja`, `poe2_character(action="record_refresh")` and `poe2_character(action="open_page")` persist `lastRefreshAt` in `state.json` and reject repeat refresh attempts within 1 minute with `ERR_REFRESH_COOLDOWN`. / 반복 호출을 막기 위해 `poe2_character(action="record_refresh")` 및 `open_page`가 `state.json`에 `lastRefreshAt`을 저장하고 1분 이내 재호출 시 `ERR_REFRESH_COOLDOWN`으로 차단합니다.
- **Host Browser Assisted (`Path A`) vs. System Browser (`Path B`):** After checking the 1-minute cooldown, either assist refresh inside the host's visible browser (one-time login; pause immediately on Cloudflare/CAPTCHA/login walls) or open your system browser manually, then copy from **`IMPORT CODE FOR PATH OF BUILDING`** (not the **ACCOUNT** copy button) into `poe2_import_pob(mode="clipboard")`. / 1분 쿨다운 확인 후 호스트 내장 브라우저(1회 로그인, 캡차·로그인 만료 시 즉시 중지) 또는 기본 브라우저에서 수동 새로고침한 뒤 **IMPORT CODE FOR PATH OF BUILDING** 코드(계정명 복사 버튼 제외)를 복사해 `poe2_import_pob(mode="clipboard")`로 가져옵니다.
- **v1 vs. v2 Scope (버전 범위):** v1 relies on `poe.ninja` to avoid GGG OAuth app registration delays; browserless direct API refresh via an official GGG OAuth client is planned as a future v2 option. / v1은 GGG OAuth 앱 심사 지연을 피하기 위해 `poe.ninja`를 사용하며, 공식 GGG OAuth 클라이언트 기반 무브라우저 직접 API 새로고침은 향후 v2 옵션입니다.

---

## Documentation & Manifests / 문서 및 매니페스트

- Detailed Architecture & Design: [detailed_design.md](detailed_design.md)
- Advisor Skill Instructions: [skills/poe2-advisor/SKILL.md](skills/poe2-advisor/SKILL.md)
- Codex Windows Manifest: [manifests/codex-plugin.json](manifests/codex-plugin.json)
- Antigravity Windows Manifest: [manifests/antigravity-plugin.json](manifests/antigravity-plugin.json)

---

## License, Attribution & Disclaimer / 라이선스·출처 및 면책 조항

- **License (라이선스):** Released under the [MIT License](LICENSE). / [MIT 라이선스](LICENSE)에 따라 배포됩니다.
- **Third-Party Attribution (서드파티 출처):** Uses the official [Path of Building Community (PoE2)](https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2) headless runtime (`MIT License`), downloaded directly from official GitHub Releases only upon explicit user approval (not redistributed in this repository). / 사용자 명시 동의 시 공식 GitHub Releases에서 직접 내려받는 [Path of Building Community (PoE2)](https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2)(`MIT License`) 헤드리스 런타임을 사용하며, 이 저장소에 재배포하지 않습니다.
- **Disclaimer (면책 조항):** This is an unofficial fan-made project and is not affiliated with, endorsed by, or sponsored by Grinding Gear Games or Kakao Games. *Path of Exile 2* is a trademark of Grinding Gear Games. / 본 프로젝트는 비공식 팬 제작 도구이며 Grinding Gear Games 또는 Kakao Games와 제휴·보증·후원 관계가 없습니다. *Path of Exile 2*는 Grinding Gear Games의 상표입니다.
