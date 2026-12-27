# OpenSky 앱을 사용하는 도구

예시의 `scope_…`, `win_…`, `view_…`, `plan_…`, `br_…`는 같은 MCP 세션의 실제 응답값으로 바꾼다. 비밀번호, 인증 코드와 키는 앱에서 직접 입력한다. 화면 공유를 허용하면 선택한 범위의 다른 창이나 알림도 보일 수 있다.

## 워크플로 작성과 저장

`opensky_learn_workflow`에 다음 인수를 전달하면 로컬 승인 후 편집기가 열린다. 아래 예시는 페이지 찾기 창에 검색어를 넣는 두 단계를 제안한다.

```json
{
  "request": {
    "kind": "compose",
    "workflowId": "find-text",
    "steps": ["find on page", "type {{query}}"]
  }
}
```

1. 직접 학습하려면 `{"request":{"kind":"learn","workflowId":"find-text"}}`를 사용한다. 사용자가 앱에 입력한 지원 명령을 최대 8단계까지 학습한다. 타이핑과 클릭은 입력 자리표시자로 바뀐다. 한 창만 공유 중이면 학습할 수 없다.
2. 응답으로 받은 `draftId`로 `opensky_learn_workflow`에 `{"request":{"kind":"review","draftId":"draft_…"}}`를 보낸다. 직접 작성한 경우 이미 검토 화면이 열려 있다. 폐기하려면 `review` 대신 `discard`를 사용한다.
3. `opensky_save_workflow`에 `{"draftId":"draft_…"}`를 보내면 검토 화면을 표시한다. **앱에서 Enter를 눌러야 저장된다.** Esc는 초안을 폐기한다. `opensky_list_workflows`로 실제 저장과 입력 항목을 확인한다.

`opensky_delete_workflow`는 목록에서 받은 `workflowId`와 `revision`이 모두 일치하고 로컬 사용자가 승인한 경우에만 삭제한다.

## 저장한 워크플로 실행

1. `opensky_scope`에 `{"action":"pick_window"}`를 보내고 사용자가 선택한 창의 `windowRef`를 받는다. 전체 화면이 필요한 경우에만 `pick_display`를 선택한다.
2. `opensky_inspect`에 `{"windowRef":"win_…","mode":"controls"}`를 보내 현재 `viewId`를 받는다.
3. `opensky_list_workflows`에 `{}`를 보낸다. 최대 32개씩 반환하며 `nextCursor`가 있으면 다음 호출의 `cursor`로 넘긴다.
4. `opensky_prepare_workflow`에 아래 인수를 전달한다. `revision`은 반드시 실제 목록의 값을 사용한다. 입력이 없는 경우 `inputs`는 `{}`다.

```json
{
  "viewId": "view_…",
  "workflowId": "find-text",
  "revision": 123456,
  "inputs": {"query": "프로젝트 일정"}
}
```

5. 미리보기를 확인하고 60초 안에 `opensky_run`에 `{"planId":"plan_…"}`를 보낸다. 로컬 확인 창의 승인 후에도 원본 앱의 단계별 검사가 적용된다. 대상 창이나 저장본이 바뀌면 다시 준비한다. 같은 계획을 다시 보내도 중복 실행하지 않는다.

## 격리 브라우저

| 도구 | 인수 예시 |
| --- | --- |
| `opensky_browser_open` | `{"url":"https://example.org/"}` |
| `opensky_browser_action` | `{"browserId":"br_…","action":{"kind":"type","group":"검색","name":"검색어","text":"프로젝트"}}` |
| `opensky_browser_action` | `{"browserId":"br_…","action":{"kind":"select","name":"정렬","option":"최신순"}}` |
| `opensky_browser_action` | `{"browserId":"br_…","action":{"kind":"click","name":"조회"}}` |
| `opensky_browser_close` | `{"browserId":"br_…"}` |

동작 예시의 이름은 실제 페이지에 보이는 고유한 이름으로 바꾼다. 필요하면 `group`으로 범위를 좁힌다. 한 번에 하나의 임시 창만 열리며 현재 세션이 연 창에만 접근한다. 사용자가 앱에서 각 조작을 검토한다. HTTPS 최종 주소를 사용한다. 다른 출처로의 이동, 다운로드, 임의 스크립트, 기존 브라우저 로그인 세션은 지원하지 않는다. 한 창만 공유 중이면 격리 브라우저를 열거나 조작할 수 없다.

## 요청 전달, 음성과 녹화

- `opensky_assist`에 `{"scope":"scope_…","mode":"ask","text":"이 창에서 선택된 항목이 뭐야?"}`를 전달한다. `ask`는 읽기 전용, `act`는 AI의 다단계 조작, `builtin_only`는 내장 명령 전용이다. 로컬 승인 후 AI 모드에서는 화면과 요청이 설정된 제공자에게 전달될 수 있다. 답변은 OpenSky 앱에서 확인한다.
- `opensky_voice`의 `action`은 `request_local`, `request_clip`, `request_live`, `stop` 중 하나다. 요청한 방식과 현재 설정이 맞지 않으면 제공자 설정이 열린다. 사용자가 음성과 화면 공유 방식을 확인하고 앱의 마이크 버튼으로 시작한다. 로컬 음성 인식도 요청 내용이나 화면의 외부 전송 여부와는 별개다. `stop`은 활성 음성 세션을 종료한다.
- `opensky_record`는 `{"scope":"scope_…","seconds":5}`처럼 호출한다. `pick_display`로 선택한 화면 전체를 승인 후 1~15초 동안 소리 없이 녹화해 Windows 동영상 폴더에 WebM으로 저장한다. 녹화 파일 내용은 MCP로 전송하지 않는다.

`jobId`가 반환되면 `opensky_status`에 `{"jobId":"job_…"}`를 보내 결과를 확인한다. `awaiting_user`는 사용자의 직접 조작이 필요하다는 뜻이다. `unknown`이면 먼저 앱에서 결과를 확인한다. 진행 중인 작업은 Esc 또는 `opensky_cancel`의 `{"target":{"current":true}}`로 중지한다. 이미 완료된 입력은 그대로 남는다.
