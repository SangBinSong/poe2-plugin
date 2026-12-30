# PoE2 Build Advisor (`poe2-mcp`)

**Path of Exile 2**를 플레이하면서 **Codex** 또는 **Antigravity** 채팅창으로 내 캐릭터의 빌드 조언, 아이템 비교, 생존·딜 진단, 빌드 전환 가이드를 받을 수 있는 **Windows 로컬 전용 MCP 플러그인**입니다.

> 비밀번호, `POESESSID` 쿠키, OAuth 토큰을 요구하거나 저장하지 않습니다.  
> PC에 Path of Building 2(PoB2)를 별도로 설치하지 않아도, 동의 후 필요한 계산 런타임만 로컬에 내려받아 동작합니다.

---

## 이 도구로 할 수 있는 것

- **드랍·상점·거래소 아이템 즉시 비교:** 인게임에서 `Ctrl+C`로 복사한 아이템(한국어 클라이언트 포함)이 지금 낀 장비보다 얼마나 좋아지는지, 요구 능력치가 부족하지 않은지 바로 계산합니다.
- **생존·딜 원인 진단:** 원소/카오스 저항 상한, 속성별 최대 피격(Max Hit), EHP, 명중률, 정신력(Spirit), 보조 젬 중복 여부까지 한 번에 점검해 무엇부터 고쳐야 할지 우선순위를 알려줍니다.
- **내 캐릭터별 빌드 프로필 기억:** 매번 *"나 무슨 직업이고 무슨 빌드야"*라고 다시 설명하지 않아도, 캐릭터별 빌드명·주력 스킬·핵심 작동 로직·현재 진행 단계를 로컬에 기억합니다. 공략 없이 플레이 중이면 비슷한 PoE2 빌드를 웹에서 찾아 추천해 줍니다.
- **웹 공략 24시간 신선도 확인:** 연결해 둔 웹 공략이 24시간이 지나면 질문 시점에 다시 확인하고, 바뀐 내용이 있으면 알려줍니다.
- **육성 중 빌드 전환(리스펙) 가이드:** 다른 빌드로 갈아탈 때 **핵심 작동 로직이 현재 상태에서 성립하는지 먼저 판정**한 뒤, 바꿔야 할 범위(패시브·장비·스킬·정신력)와 단계별 전환 순서를 안내합니다. *(※ 골드 리스펙 비용 자동 계산은 범위 외입니다.)*
- **임시 변경 추적:** `poe.ninja`를 매번 새로고침하지 않고도, 방금 바꾼 장비나 보조 젬을 임시 상태(`workingPatch`)로 반영해 대화를 이어갈 수 있습니다.

---

## 빠른 시작

### 요구 사항
- **Windows** + **Node.js 22 LTS** *(단일 번들 `bundle/server.mjs`가 포함되어 있어 `npm install`·빌드가 필요 없습니다.)*
- **Codex** 또는 **Antigravity**

### 0. AI에게 설치 맡기기

Codex 또는 Antigravity 채팅창에 아래 문장을 그대로 붙여넣으면 됩니다:

> *"이 저장소의 README에 있는 AI 설치 가이드대로 `poe2-mcp`를 설치하고 연결해줘."*

<details>
<summary><strong>AI 설치 에이전트용 지침 (Codex / Antigravity)</strong></summary>

1. **Node.js 확인 (기존 설치본 우선 재사용):** `node -v`로 현재 환경 또는 AI가 이미 사용 중인 Node.js가 `>=22`인지 확인합니다. 이미 Node.js 22 이상이 있으면 Volta를 새로 설치하지 말고 기존 실행 파일 경로(`where.exe node` 등)를 그대로 사용합니다. 없을 때만 Node.js 22 LTS(또는 Volta)를 설치합니다.
2. **번들 확인 (`npm install`/빌드 생략):** 저장소에 포함된 `bundle/server.mjs`가 존재하는지 확인합니다. 일반 사용 설치에서는 `npm install`이나 `npm run build`를 실행할 필요가 없습니다.
3. **호스트 연결:**
   - **Antigravity:** 저장소 루트의 `plugin.json` / `mcp_config.json`을 기준으로 플러그인을 등록합니다.
   - **Codex (Windows):** 확인된 `node.exe` 절대 경로(또는 Volta)로 아래 명령을 실행합니다.
     - `codex mcp add poe2-mcp -- "<node-path>" "<repo-path>/bundle/server.mjs"`
     - `%USERPROFILE%\.codex\config.toml`의 `[mcp_servers.poe2-mcp]` 아래에 `env_vars = ["LOCALAPPDATA", "APPDATA", "USERPROFILE", "PATH", "PATHEXT", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP", "VOLTA_HOME", "POE2_MCP_HOME"]`, `startup_timeout_sec = 30`, `tool_timeout_sec = 180`을 추가합니다.
     - `skills/poe2-advisor/SKILL.md`를 `%USERPROFILE%\.agents\skills\poe2-advisor\SKILL.md`에 복사합니다.
4. **설치 확인:** `codex mcp list` 및 MCP 도구 목록에 `poe2_build_profile`을 포함한 6개 도구가 노출되는지 확인한 뒤 사용자에게 결과를 보고합니다. (PoB2 런타임 설치나 `poe.ninja` 로그인은 사용자의 명시적 동의 없이 자동 진행하지 않습니다.)

</details>

### 1. 직접 연결하기 (`npm install`·빌드 불필요)

저장소에 `bundle/server.mjs` 단일 번들이 미리 빌드되어 있으므로, Node.js 22 이상만 있으면 바로 연결할 수 있습니다.

#### Antigravity
저장소를 플러그인으로 로드하면 루트의 [plugin.json](plugin.json)과 [mcp_config.json](mcp_config.json)이 `node bundle/server.mjs`를 자동으로 연결합니다.

#### Windows Codex CLI
`node.exe` 절대 경로(또는 Volta)로 `stdio` 서버를 등록합니다:

```powershell
codex mcp add poe2-mcp -- "C:\Program Files\Volta\volta.exe" run node "<repo-path>/bundle/server.mjs"
```

Codex는 Windows MCP 서브프로세스의 환경변수를 필터링하므로, `%USERPROFILE%\.codex\config.toml`의 `[mcp_servers.poe2-mcp]` 아래에 아래 설정을 추가해 주세요:

```toml
env_vars = ["LOCALAPPDATA", "APPDATA", "USERPROFILE", "PATH", "PATHEXT", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP", "VOLTA_HOME", "POE2_MCP_HOME"]
startup_timeout_sec = 30
tool_timeout_sec = 180
```

등록 확인 및 글로벌 스킬 설치:

```powershell
codex mcp list
codex mcp get poe2-mcp
```

- 모든 저장소에서 `poe2-advisor` 스킬을 자동 인식하려면 [skills/poe2-advisor/SKILL.md](skills/poe2-advisor/SKILL.md)를 `%USERPROFILE%\.agents\skills\poe2-advisor\SKILL.md`에 복사하세요.

### 3. 바로 시작하기

별도 명령어를 외울 필요 없이 채팅창에 바로 말하면 됩니다.

1. 처음 질문하면 현재 캐릭터와 빌드가 등록돼 있는지 먼저 확인합니다.
2. **PoB2 코드가 있다면:** 코드를 복사한 뒤 *"방금 복사한 PoB 코드 가져와줘"*라고 말하세요.
3. **계산 엔진 설치:** DPS/EHP 시뮬레이션이 처음 필요할 때 PoB2 `v0.28.0` 헤드리스 런타임 다운로드 동의를 한 번 요청합니다. (원치 않으면 설치하지 않고 텍스트 기반 가이드를 받을 수 있습니다.)

---

## 게임 중 활용 예시

채팅창에 아래처럼 편하게 물어보세요.

- **아이템 비교:** *"상점에서 이 활 떴는데 지금 낀 거랑 비교해줘"* (인게임 `Ctrl+C` 텍스트 붙여넣기 또는 클립보드 바로 비교)
- **생존 진단:** *"T5 맵에서 계속 원콤 나는데 내 캐릭터 뭐부터 고쳐야 해?"*
- **보조 젬 선택:** *"주력기 4소켓 뚫었는데 보조 젬 뭐 넣는 게 제일 세?"*
- **거래소 쇼핑:** *"반지 3개 찾았는데 내 빌드 기준으로 뭐 사는 게 제일 이득이야?"*
- **빌드 추천:** *"지금 공략 없이 레인저로 키우고 있는데 비슷한 PoE2 빌드 추천해줘"*
- **빌드 전환:** *"지금 상태에서 사이클론 빌드로 갈아타도 돼? 변경 순서 알려줘"*
- **최신화:** *"방금 장비 바꿨어. 캐릭터 정보 다시 가져와줘"*

---

## `poe.ninja` 연동 및 새로고침 방법

### 카카오 계정 연동 팁 (처음 1회)
1. [카카오 PoE 홈페이지](https://poe.kakaogames.com/)에 로그인한 뒤 **English**를 눌러 글로벌 계정과 동일한지 확인합니다.
2. 같은 브라우저에서 [poe.ninja 계정 페이지](https://poe.ninja/ko/account)를 연동합니다. (연동은 `poe.ninja`에만 부여되며 언제든 [GGG Applications](https://www.pathofexile.com/my-account/applications)에서 취소할 수 있습니다.)

### 게임 내 변경 사항 반영하기
`poe.ninja` 자동 크롤링은 수 시간 간격으로 갱신되므로, 방금 바꾼 장비·젬·패시브를 즉시 반영하려면 아래 순서를 따르세요.

1. PoE2 게임 내에서 **지역 이동(마을/은신처 진입)** 또는 **캐릭터 선택 화면 복귀**를 합니다. (그래야 GGG API에 최신 상태가 저장됩니다.)
2. `poe.ninja` 계정/캐릭터 목록(`https://poe.ninja/poe2/account`)에서 **Refresh**를 누르고 `Last fetched` 시간이 갱신될 때까지 기다립니다.
   - **Path A (호스트 내장 브라우저 보조):** 내장 브라우저에 1회 로그인해 두면 이후 새로고침을 보조할 수 있습니다. (Cloudflare/캡차/로그인 만료 시 즉시 중지하고 사용자에게 요청합니다.)
   - **Path B (기본 브라우저 수동):** `poe2_character(action="open_page")`로 기본 브라우저를 열어 직접 새로고침합니다.
3. 캐릭터 페이지에서 **`IMPORT CODE FOR PATH OF BUILDING`** 항목의 코드를 복사합니다.
   - ⚠️ **주의:** 상단 **ACCOUNT** 옆의 첫 번째 복사 버튼은 계정명을 복사합니다. 반드시 **`IMPORT CODE FOR PATH OF BUILDING`** 쪽을 복사하세요.
4. 채팅에서 *"복사한 코드로 가져와줘"*라고 말하면 로컬에서 안전하게 반영합니다.

> **1분 새로고침 쿨다운:** `poe.ninja` 반복 요청을 막기 위해 `state.json`에 마지막 새로고침 시각(`lastRefreshAt`)을 기록하며, 1분 이내 재시도 시 `ERR_REFRESH_COOLDOWN`으로 자동 차단됩니다.

---

## 프라이버시 & 안전 안내

- **자격 증명 미보관:** 게임 비밀번호, `POESESSID` 쿠키, OAuth 토큰을 절대 요청하거나 저장하지 않습니다.
- **게임 비간섭:** 게임 메모리 읽기, 패킷 후킹, 매크로 입력 기능을 전혀 포함하지 않습니다.
- **원본 PoB 코드 보호:** 기본 클립보드(`mode="clipboard"`) 및 파일(`mode="file"`) 가져오기는 로컬에서만 디코딩하며, 요약 조회 시 계정명·캐릭터명·자유 메모는 LLM 컨텍스트로 보내기 전에 제거합니다.
- **로컬 저장 위치:** 모든 캐릭터·빌드 프로필(`state.json`, `schemaVersion: 2`), 스냅샷, PoB2 런타임은 `%LOCALAPPDATA%\poe2-mcp\`에 저장되며 Codex와 Antigravity가 공유합니다. 다른 폴더를 쓰려면 `POE2_MCP_HOME` 환경변수로 지정할 수 있습니다.
  - **자동 마이그레이션:** 이전 버전 `state.json`(`schemaVersion: 1`)이 있으면 첫 실행 시 원본을 `state.v1.bak.json`으로 자동 백업한 뒤 최신 스키마로 안전하게 업그레이드합니다. 파일을 수동으로 삭제할 필요가 없습니다.
- **웹 조회 범위:** 외부 웹 공략 확인은 질문 시점에만 호스트 AI가 수행하며(백그라운드 자동 크롤링 없음), 공략 본문 전체를 복제·저장하지 않고 요약 메타데이터만 보관합니다. 조회 실패 시(Cloudflare/오프라인 등) 캐시된 프로필과 1줄 경고로 폴백합니다.
- **v1 / v2 안내:** v1은 GGG OAuth 앱 심사 지연을 피하기 위해 `poe.ninja`를 활용합니다. 공식 GGG OAuth 클라이언트 기반 무브라우저 직접 API 갱신은 향후 v2 옵션입니다.

---

<details>
<summary><strong>개발자 및 고급 설정 (MCP 도구 구성 · 테스트 · 문서)</strong></summary>

### 6-Tool MCP 구성

| Tool | Purpose |
| --- | --- |
| `poe2_build_profile` | Fast local context gate (`get_context`), canonical build profile (`set`), 24h web-guide freshness (`mark_checked`), and transition lifecycle (`set_transition`, `commit_transition`, `cancel_transition`). |
| `poe2_character` | Manage character slots (`list`, `register`, `select`, `unlink`), open `poe.ninja` shortcuts (`open_page`), enforce 1-minute refresh cooldown (`record_refresh`), attach/unlink guides (`set_guide`, `unlink_guide`), track stage (`set_guide_stage`), and clear working patches (`clear_working_patch`). |
| `poe2_engine` | Inspect headless PoB2 `v0.28.0` runtime `status`, run opt-in `install` (requires user approval), and read sanitized `diagnostics`. |
| `poe2_import_pob` | Decode and validate PoB2 codes via `clipboard` (default), local `file`, or opt-in `inline`, and promote Tier 2 snapshots via `confirmHash`. |
| `poe2_get_build_summary` | Return structured, PII-redacted build summaries (`items`, `skills`, `passives`, `offense`, `defense`, `attributes`, `config`, `presets`), `compareGuidePassives`, working patch support, and freshness metadata. |
| `poe2_simulate_change` | Run isolated batch delta simulations (up to 10 candidates) supporting `item_swap` (including `clipboard` source), `passive_delta`, `skill_change`, `config_change`, `composite`, and `applyAsWorkingPatch`. |

### 개발 · 번들 재생성 및 테스트 실행

소스를 수정한 뒤에는 `npm run build`로 `dist/`와 단일 번들 `bundle/server.mjs`를 함께 다시 생성해 커밋하세요.

```powershell
npm install
npm run build   # tsc && esbuild -> bundle/server.mjs
npm test
```

*(macOS/Linux에서는 Windows 전용 PoB2 실엔진 스모크 테스트 1건이 자동 스킵됩니다.)*

### 문서 및 매니페스트
- 상세 아키텍처 및 설계: [detailed_design.md](detailed_design.md)
- 빌드 프로필·컨텍스트 게이트 설계: [docs/designs/build-profile-context-gate-design.md](docs/designs/build-profile-context-gate-design.md)
- 어드바이저 스킬 지침서: [skills/poe2-advisor/SKILL.md](skills/poe2-advisor/SKILL.md)
- Codex 매니페스트: [.codex-plugin/plugin.json](.codex-plugin/plugin.json), [.mcp.json](.mcp.json), [manifests/codex-plugin.json](manifests/codex-plugin.json)
- Antigravity 매니페스트: [plugin.json](plugin.json), [mcp_config.json](mcp_config.json), [manifests/antigravity-plugin.json](manifests/antigravity-plugin.json)

</details>

---

## 라이선스·출처 및 면책 조항 / License, Attribution & Disclaimer

- **License:** Released under the [MIT License](LICENSE). / [MIT 라이선스](LICENSE)에 따라 배포됩니다.
- **Third-Party Attribution:** Uses the official [Path of Building Community (PoE2)](https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2) headless runtime (`MIT License`), downloaded directly from official GitHub Releases only upon explicit user approval (not redistributed in this repository). / 사용자 명시 동의 시 공식 GitHub Releases에서 직접 내려받는 [Path of Building Community (PoE2)](https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2)(`MIT License`) 헤드리스 런타임을 사용하며, 이 저장소에 재배포하지 않습니다.
- **Disclaimer:** This is an unofficial fan-made project and is not affiliated with, endorsed by, or sponsored by Grinding Gear Games or Kakao Games. *Path of Exile 2* is a trademark of Grinding Gear Games. / 본 프로젝트는 비공식 팬 제작 도구이며 Grinding Gear Games 또는 Kakao Games와 제휴·보증·후원 관계가 없습니다. *Path of Exile 2*는 Grinding Gear Games의 상표입니다.
