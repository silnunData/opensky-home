# 포함한 OpenSky 소스

[saadkamal/opensky v0.9.18](https://github.com/saadkamal/opensky/tree/84b73fba3e4b82ebfff777848c0716fd1aa8a20d)에서 앱 실행에 필요한 코드, 아이콘, 모델 서버 빌드 레시피와 Windows 헬퍼를 가져왔습니다. 원 저작자 Saad Kamal 및 OpenSky 기여자의 [MIT 라이선스](LICENSE)를 유지합니다.

원본 저장소의 명령줄 앱, 배포용 패키징과 테스트 도구는 배포 대상에서 제외했습니다. 의존성 설치와 실행에는 상위 디렉터리의 [package.json](../package.json) 및 잠금 파일을 사용하세요.

| 경로 | OpenSky Home에서 변경한 부분 |
| --- | --- |
| `app/main.js` | MCP 전용 앱 초기화, 자동 시작·업데이트·단축키 및 추가 인스턴스 처리 분리, 사용자 중지·실행 완료 전달, 활성 입력 대상 확인 |
| `app/browser/index.js` | 현재 임시 창의 수명에 세션을 연결 |
| `app/controls/windows-helper.cs`, `app/controls/map.js` | 포커스된 필드의 입력 가능 여부 확인과 암호 필드 배제 |
| `app/overlay.js` | 양방향 안내선과 수직·수평선 표시 |
| `app/workflows.js` | 컴파일·매개변수 바인딩 공유, 실행·삭제 직전 대상 버전 확인 |

[MCP 서버](../src/server.cjs)는 공식 SDK와 stdio를 사용합니다. [브리지](../src/bridge.cjs)는 요청이 있을 때 로컬 Electron 프로세스를 시작하며, 임시 Windows 명명된 파이프와 세션별 난수로 연결을 확인합니다. [세션 관리](../src/session.cjs)는 창·모니터 선택과 입력 순서를 관리하고, [Windows 확장](../native/Windows.cs)은 UI Automation과 Win32를 사용합니다.
