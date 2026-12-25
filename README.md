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

## 5-Tool MCP Surface / MCP 도구 구성

| Tool | Purpose (EN / KO) |
| --- | --- |
| `poe2_character` | Manage character slots (`list`, `register`, `select`, `unlink`), open saved `poe.ninja` shortcuts (`open_page`), and attach/unlink build guides (`set_guide`, `unlink_guide`). / 캐릭터 슬롯, `poe.ninja` 바로가기 및 가이드 URL 관리 |
| `poe2_engine` | Inspect headless PoB2 `v0.28.0` runtime `status`, run opt-in `install` (host-confirmable side effect), and read sanitized `diagnostics`. / PoB2 `v0.28.0` 헤드리스 런타임 상태 확인, 옵트인 설치(호스트 확인 필요) 및 정제된 진단 로그 조회 |
| `poe2_import_pob` | Decode and validate PoB2 codes via `clipboard` (default, host-confirmable), local `file`, or opt-in `inline`, and promote Tier 2 snapshots via `confirmHash`. / 클립보드(기본)·로컬 파일·인라인(옵트인) PoB2 코드 디코딩/검증 및 Tier 2 스냅샷 확정 |
| `poe2_get_build_summary` | Return structured, PII-redacted build summaries (`items`, `skills`, `passives`, `offense`, `defense`, `config`) with freshness metadata (`sourceUpdatedAt`, `localReadAt`, `stale`). / 개인정보가 제거된 구조화 빌드 요약 및 신선도 메타데이터 반환 |
| `poe2_simulate_change` | Run isolated batch delta simulations (up to 10 candidates) via the headless PoB2 worker. / 헤드리스 PoB2 워커를 통한 최대 10개 후보의 격리된 배치 변화량 시뮬레이션 |

---

## Privacy & Local-Only Architecture / 프라이버시 및 로컬 전용 아키텍처

- **Zero Credentials (자격 증명 미보관):** Never requests, reads, or stores game passwords, `POESESSID` cookies, or OAuth tokens.
- **Local Shared State (로컬 공유 상태):** All snapshots, character slots, and runtime files are stored locally under `%LOCALAPPDATA%\poe2-mcp\` (overridable via `POE2_MCP_HOME`), shared safely between Codex and Antigravity.
- **Raw PoB Codes Out of Model Context (원본 PoB 코드 격리):** `poe2_import_pob(mode="clipboard")` (default) and `mode="file"` process raw PoB codes locally without sending raw strings to the LLM, and `poe2_get_build_summary` strips account names, character names, and free-text notes.

---

## Documentation & Manifests / 문서 및 매니페스트

- Detailed Architecture & Design: [detailed_design.md](detailed_design.md)
- Advisor Skill Instructions: [skills/poe2-advisor/SKILL.md](skills/poe2-advisor/SKILL.md)
- Codex Windows Manifest: [manifests/codex-plugin.json](manifests/codex-plugin.json)
- Antigravity Windows Manifest: [manifests/antigravity-plugin.json](manifests/antigravity-plugin.json)
