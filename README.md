# OpenSky Home

Windows에서 실행하는 로컬 MCP 서버입니다. [OpenSky v0.9.18](https://github.com/saadkamal/opensky/tree/v0.9.18)의 화면 관찰과 조작, 음성·브라우저·워크플로 기능에 Windows 도구 10개를 더했습니다. **도구 42개와 한국어 스킬 11개**를 하나의 독립 저장소에서 관리합니다.

“이 창에서 저장 버튼 위치만 표시해 줘”, “선택한 창을 왼쪽으로 옮겨 줘”, “반복하는 페이지 검색을 워크플로로 만들어 줘”처럼 요청할 수 있습니다.

## Windows에서 시작하기

Node.js 22.14 이상과 데스크톱 세션이 필요합니다. 개발·검증에는 Windows x64, Node.js 24를 사용했습니다. Windows의 .NET Framework 4.x C# 컴파일러와 UI Automation 구성 요소를 사용합니다.

```powershell
git clone https://github.com/silnunData/opensky-home.git
Set-Location opensky-home
npm.cmd ci --ignore-scripts
npm.cmd run setup
npm.cmd test
node scripts/config.cjs --write
```

마지막 명령은 저장소 안에만 **OpenCode V2**용 `opencode.json`을 만듭니다. 기존 파일은 덮어쓰지 않습니다. 이 폴더에서 OpenCode를 시작하세요. 절대 경로가 들어 있는 생성 파일은 Git에서 제외됩니다. 프로젝트를 이동했다면 `node scripts/config.cjs`로 새 설정을 출력해 경로를 확인하세요. [OpenCode MCP 설정](https://opencode.ai/docs/mcp-servers/)과 [스킬 경로 설정](https://opencode.ai/docs/skills/)을 사용합니다.

다른 stdio 호스트에서는 실행 명령을 `node`, 인수를 이 저장소의 `src/server.cjs` 절대 경로 하나로 지정하세요. 호스트가 스킬 검색을 지원하면 [skills](skills)를 추가하세요. 관리자 권한과 별도 Windows MCP가 필요하지 않습니다. 브라우저의 기존 로그인 세션에는 호스트에서 별도로 허용한 Playwright 연결을 사용할 수 있습니다.

## 첫 요청

1. “OpenSky 연결 상태만 확인해 줘”로 시작하세요. `opensky_capabilities`가 `runtime: idle`을 반환해도 정상입니다. 서버 초기화와 도구 목록 조회는 Electron을 실행하지 않습니다.
2. “현재 작업 창에서 저장 버튼을 찾아서 위치만 표시해 줘”처럼 요청하세요. `opensky_scope`의 `pick_window`를 허용한 뒤 4초 안에 대상 창을 앞으로 가져옵니다. 다음 확인창에서 앱 이름을 확인하세요.
3. 버튼 이름 공유가 필요하면 `opensky_settings`의 `privacy`에서 **Share button names**를 직접 켭니다. 지원되는 AI 설정에서만 표시됩니다. 화면 이미지 전송에는 별도의 로컬 확인이 필요합니다.
4. 중단하려면 작업 중 Esc를 누르거나 `opensky_cancel`에 `{"target":{"current":true}}`를 보냅니다. 이미 전달된 입력은 유지됩니다. 작업이 끝나면 `opensky_scope`의 `release`로 공유를 해제하세요.

## 도구 42개

아래 표의 도구 이름 앞에는 모두 `opensky_`가 붙습니다. 실제 인수·범위는 MCP `tools/list`에서 확인할 수 있습니다.

| 기능 | 도구 | 개수 |
| --- | --- | ---: |
| 연결 및 설정 | capabilities, diagnose, scope, settings | 4 |
| [화면 관찰과 안내](docs/desktop.md) | inspect, zoom, highlight, numbers, choose_number, wait | 6 |
| [앱 조작과 캡처](docs/desktop.md) | open, move, click, scroll, press, type, capture | 7 |
| [녹화와 음성](docs/flows.md) | record, voice, assist | 3 |
| [임시 브라우저](docs/flows.md) | browser_open, browser_action, browser_close | 3 |
| [워크플로](docs/flows.md) | list_workflows, learn_workflow, save_workflow, delete_workflow, prepare_workflow, run | 6 |
| 작업 상태와 중지 | status, cancel, resume | 3 |
| [Windows 창 관리](docs/windows.md) | window_list, window_focus, window_move, window_resize, window_state | 5 |
| [Windows 컨트롤과 텍스트](docs/windows.md) | ui_tree, drag, multi_select, multi_edit, clipboard | 5 |

## 한국어 스킬과 도구 제한

기본값은 42개입니다. 스킬 문서는 사용 순서를 안내합니다. 서버가 실제로 노출하고 실행할 수 있는 도구를 줄이려면 `OPENSKY_SKILLS`에 허용할 스킬 이름을 쉼표로 구분해 지정하세요. [스킬별 목록](skill-tools.json)에 있는 도구의 합집합과 상태 확인·중지 기능만 노출됩니다. 등록되지 않은 스킬 이름이 있으면 서버가 시작되지 않습니다.

예를 들어 다음 명령은 화면 읽기와 위치 안내용 설정을 출력합니다. 번호를 눌러 선택하는 기능도 필요 없다면 `opensky-screen`만 사용하세요.

```powershell
node scripts/config.cjs opensky-screen opensky-guide
```

| 스킬 | 용도 |
| --- | --- |
| [opensky-setup](skills/opensky-setup/SKILL.md) | 연결, 진단, 설정 및 범위 선택 |
| [opensky-screen](skills/opensky-screen/SKILL.md) | 화면과 컨트롤 읽기 |
| [opensky-guide](skills/opensky-guide/SKILL.md) | 강조 표시·번호 안내 |
| [opensky-desktop](skills/opensky-desktop/SKILL.md) | 창 배치와 앱 조작, 여러 항목 선택·편집 |
| [opensky-voice](skills/opensky-voice/SKILL.md) | 음성 설정과 OpenSky AI에 작업 위임 |
| [opensky-capture](skills/opensky-capture/SKILL.md) | 영역 복사와 무음 녹화 |
| [opensky-browser](skills/opensky-browser/SKILL.md) | 로그인 정보를 가져오지 않는 임시 브라우저 |
| [opensky-workflow-author](skills/opensky-workflow-author/SKILL.md) | 반복 절차 학습, 검토 및 저장 |
| [opensky-workflow-run](skills/opensky-workflow-run/SKILL.md) | 실행 계획과 승인 후 재생 |
| [opensky-handoff](skills/opensky-handoff/SKILL.md) | 웹·PC 사이 전환, 클립보드 |
| [opensky-recovery](skills/opensky-recovery/SKILL.md) | 중지와 수동 단계 완료 확인 |

## 권한과 한계

- 앱 설정과 워크플로는 `%APPDATA%\OpenSky Home`에 보관합니다. 한 번에 하나의 데스크톱 세션을 사용하세요. 별도 HTTP 서비스는 띄우지 않습니다. 다른 프로젝트, 사용자 전역 MCP 설정, 시작 프로그램에 자동 등록하지 않습니다.
- 단일 창 모드는 확인된 버튼·일반 입력란과 탐색 키 중심입니다. 전체 모니터가 필요한 작업에는 `pick_display`를 사용합니다. 화면에 다른 앱이나 알림이 포함될 수 있습니다. 창이 바뀌면 다시 지정하세요. 클립보드는 Windows 전체에서 공유되며 별도 확인을 받습니다.
- 확인한 이미지·텍스트를 MCP 호스트가 연결된 모델에 전달할 수 있습니다. `assist`의 AI 모드는 앱이 설정된 제공자에게 요청과 화면을 보낼 수 있습니다. 특히 `act`와 워크플로 실행은 여러 동작을 수행할 수 있으므로 도구 목록 제한과 별도로 위임 범위를 확인하세요.
- 마이크 시작과 워크플로 저장은 사용자가 앱에서 직접 마칩니다. 작업에 `jobId`가 있으면 `status`로 확인합니다. `resume`은 대기 또는 일시 정지한 작업을 최신 화면과 대조한 후 수동 완료 여부를 묻습니다. 이전 입력을 재전송하지 않습니다. 결과가 `unknown`이면 실제 상태부터 확인하세요.
- 내장 OCR은 영어용입니다. 한글은 접근성 이름이나 사용자가 승인한 이미지를 활용하세요. 보호된 화면, 권한이 다른 창, UI Automation을 지원하지 않는 앱에서는 일부 기능이 제한됩니다.
- 로컬 음성 인식과 로컬 모델 서버는 선택 설치입니다. Git, CMake와 Visual Studio C++ Build Tools가 준비된 환경에서 `npm.cmd run models`를 실행하면 upstream 빌드 스크립트가 소스와 음성 모델을 내려받습니다. 사용하는 AI에 따라 별도 모델 파일·인증이 필요합니다.

## 검증과 소스

`npm.cmd test`는 공식 SDK를 통한 stdio 연결, 입력 형식, 도구 제한, 모의 화면과 작업 취소, Windows 헬퍼를 검사합니다. `npm.cmd run smoke`는 임시 데이터 폴더에서 실제 Electron 앱을 띄워 초기 상태와 진단, 빈 워크플로 목록, 창 목록 요청 거부를 확인합니다. 사용자의 창을 클릭하거나 녹화하지 않습니다.

[원본 소스와 변경 범위](upstream/README.md) · [MIT 라이선스](LICENSE)
