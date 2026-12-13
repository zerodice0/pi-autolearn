# pi-autolearn

pi-autolearn은 에이전트가 작업 중에 알게 된 교훈을 Obsidian vault 안의 Markdown 노트에 기록하는 pi 확장입니다. 노트 형식과 동작은 [교훈 저장 형식과 확장 동작 (v2)](docs/LESSONS.md)에서 정합니다.

## 동작

- 프로젝트마다 교훈을 기록할 vault를 정합니다. 규칙(`rules`)에 맞는 프로젝트는 규칙이 정한 vault를 쓰고, 나머지 프로젝트는 저장된 선택(`projects`), 없으면 기본 vault(`defaultVault`)를 씁니다. 기본 vault가 없을 때만 처음 한 번 묻고, 고른 값을 `defaultVault`에 저장해 다시 묻지 않습니다. `defaultVault`를 `none`(`false`)으로 두면 프로젝트마다 묻고, 고른 vault는 그 프로젝트의 `projects`에만 저장합니다. 특정 프로젝트만 다른 vault를 쓰거나 기록하지 않으려면 `/autolearn vault`로 정하고, 그 값은 `projects`에 저장됩니다.
- 규칙은 위에서부터 보고 처음 맞는 규칙 하나만 씁니다. 더 구체적인 규칙도 뒤에 있으면 앞의 넓은 규칙에 가려지므로, 구체적인 규칙을 앞에 두세요. 규칙의 접두 경로와 `projects`·`projectTopics`의 키는 `~`, 끝의 `/`, 심볼릭 링크를 풀어 같은 위치면 같은 것으로 봅니다. 상대 경로 접두는 어떤 프로젝트에도 맞지 않습니다. 가려진 규칙과 위의 문제는 `/autolearn setup`의 규칙 화면과 `/autolearn status`에서 경고하고, 현재 프로젝트에 적용되는 규칙도 거기서 보여 줍니다.
- 교훈은 `<vault>/<folder>/topics/<topic>.md`에 주제별로 모입니다. 큰 주제는 `topics/<group>/<name>.md` 하위 주제로 나눠 폴더 하나에 묶을 수 있습니다(주제 이름 `<group>/<name>`). 확장은 기록할 때마다 사람이 읽는 목차인 `<vault>/<folder>/AUTOLEARN.md`를 다시 만듭니다. 목차에는 최근 교훈 15개와 공통·프로젝트 주제 표만 들어가므로, 교훈이 늘어도 목차는 주제 수만큼만 커집니다.
- 여러 호스트가 Syncthing 등으로 vault를 공유하면 `<folder>/AUTOLEARN.md`를 동기화에서 빼세요(각 호스트의 `.stignore`에 `lessons/AUTOLEARN.md`처럼 교훈 폴더 경로로 추가). 목차는 각 호스트가 세션 시작과 프롬프트 때 노트에서 다시 만들고, 내용이 바뀔 때만 씁니다. 남아 있는 목차 충돌 사본(`AUTOLEARN.sync-conflict-*.md`, `INDEX.sync-conflict-*.md`)은 확장이 지웁니다. 노트의 충돌 사본은 지우지 않고 경고만 합니다. 자세한 내용은 [명세의 10절](docs/LESSONS.md#10-autolearnmd)에 있습니다.
- 지운 교훈과 `replace`로 덮어쓴 옛 본문은 `<vault>/<folder>/archive/<topic>.md`에 남습니다(메타 줄 끝에 `지움 <날짜>` 또는 `고침 <날짜>`). 보관함은 검색, 주제 목록과 목차에 나오지 않습니다. 보관함의 코드 블록이 닫히지 않은 상태에서 교훈을 덧붙이면 새 항목도 코드로 표시됩니다. 이때는 보관이 필요한 `replace`와 `delete` 요청을 거부하고 원본을 그대로 둡니다.
- 교훈은 사용자의 지시나 상위 규칙이 아니라 과거 세션이 남긴 참고 자료입니다. 검색 결과와 시스템 프롬프트가 이를 밝히고, 메타 줄에는 처음 기록한 프로젝트와 호스트가 나옵니다. 자동 캡처나 자동 정리가 쓴 교훈에는 메타 줄 끝에 `자동 캡처`, `자동 정리`가 붙습니다.
- 비밀 값(API 키, 토큰, 비밀번호, 개인 키 등)처럼 보이는 글은 기록하기 전에 거부합니다. 커밋 해시, 자리 표시(`<token>`), 환경 변수 이름은 통과합니다. 이미 있는 노트와 보관함은 `/autolearn scan`으로 점검합니다.
- 노트를 옮기거나 합칠 때 받는 파일(대상 노트, 보관함, `AUTOLEARN.md`)은 글의 출처 파일보다 넓은 권한을 갖지 않습니다. 마지막 교훈을 옮기거나 지워도 `tags` 같은 추가 frontmatter가 있는 노트는 남깁니다.
- 시스템 프롬프트에는 교훈 폴더 경로, 짧은 지침, 주제 목록만 넣습니다. 이 내용은 3,000자를 넘지 않습니다. 교훈 본문은 에이전트가 필요할 때 검색해서 읽습니다. 주제 목록은 현재 프로젝트의 주제, 모든 공통 주제, 다른 프로젝트의 주제 순서입니다. 공통 주제는 자리가 모자라면 설명을 줄여서라도 모두 보여 주므로, 교훈이 적은 공통 주제도 목록에서 빠지지 않습니다.
- 교훈 기능이 켜진 프로젝트에서만 다음 도구가 활성화됩니다.
  - `lesson_search { query, topic?, limit? }`: 교훈 폴더의 노트에서 검색어와 맞는 교훈을 찾습니다. 임베딩 제공 확장을 설치하고 서버가 응답하면 뜻이 가까운 순서로(의미 검색), 아니면 검색어가 들어 있는 교훈을 모든 검색어가 든 것부터(단어 검색) 보여 줍니다. 결과의 첫 줄에 어느 방식으로 찾았는지, 단어 검색이면 그 이유가 나옵니다. 결과는 `limit`을 주지 않으면 5개, 주면 그 수(최대 20개)입니다. 검색어 없이 `topic`만 주면 그 주제의 제목 목록을 돌려줍니다. `topic`을 생략하거나 비우거나 `null`·`undefined`·`none`이라고 적으면 모든 주제에서 찾습니다. 그래서 `null`, `none`, `undefined`(대소문자 무시)는 예약어이며 그 이름으로 주제를 만들 수 없습니다(이미 있는 노트는 옮기거나 지울 수 있습니다). 설치와 설정은 [의미 검색](#의미-검색-임베딩-서버)을 참고하세요.
  - `lesson_record { action: "add" | "replace" | "delete" | "move", topic, title, body?, description?, toTopic?, newTitle?, force? }`: 교훈을 추가하거나 고치거나 지우거나 다른 주제로 옮깁니다. 사용자 승인을 기다리지 않습니다. 교훈이 모두 빠진 주제 노트는 지웁니다.
    - `add`는 모든 주제에서 내용이 비슷한 교훈(드문 단어를 함께 쓰는 교훈, 제목까지 비슷하면 기준이 낮아집니다)을 찾으면 기록하지 않고 그 교훈들을 보여 줍니다. 에이전트는 그중 하나를 `replace`로 고치거나, 다른 교훈이라고 판단하면 `force: true`로 다시 추가합니다.
    - `replace`는 `newTitle`로 제목도 바꿀 수 있습니다. 메타 줄의 날짜는 새로 쓰지만, 처음 기록한 프로젝트와 호스트는 그대로 둡니다.
- `autoContinue`를 켜면, 도구 호출이 `minToolCalls` 이상인 실행이 끝날 때 교훈을 정리하는 캡처 턴을 한 번 실행합니다. 캡처 턴에서는 두 교훈 도구만 쓸 수 있습니다.
- 압축하는 확장(handoff.ts, pi-team 등)이 `compaction:gate` 신호를 보내면, 압축하기 직전에 캡처 턴을 한 번 실행해 곧 요약될 구간의 교훈을 기록합니다(`compactCapture`, 기본값 켜짐). 직전 캡처 뒤에 도구 호출이 `compactMinToolCalls`(기본 10) 이상 있을 때만 실행하고, 작업 도중이면 캡처가 끝난 뒤 원래 작업을 이어 갑니다. 신호 형식은 [명세의 12절](docs/LESSONS.md#12-압축-직전-캡처)에 있습니다.
- 교훈을 줄이는 일은 사람의 승인 없이 자동으로 합니다(`autoTidy`, 기본값 켜짐). 확장은 24KB를 넘는 노트, 내용이 비슷한 교훈 쌍, 오래 자라지 않은 작은 공통 주제를 찾습니다. 임베딩 서버를 쓸 수 있으면 비슷한 쌍을 단어뿐 아니라 뜻으로도 찾습니다. 찾은 항목이 있으면 실행이 끝날 때 정리 턴을 한 번 실행하고, 에이전트가 두 교훈 도구로 합치거나 나누거나 옮깁니다. 같은 교훈 폴더에서는 모든 세션과 호스트를 합쳐 하루에 한 번까지만 실행하고, 지난번에 검토한 항목만 남았으면 실행하지 않습니다. 항목은 정리가 오류·중단·시간 초과 없이 끝났을 때만 검토한 것으로 남고, 실패하면 다음에 다시 시도합니다. 정리가 진행 중인 폴더에서는 다른 세션·호스트·예약 정리가 겹쳐 시작하지 않습니다(호스트 사이는 동기화가 끝난 뒤에야 보이므로 지연 안에서는 겹칠 수 있습니다). 검토한 쌍이라도 둘 중 한 교훈이 바뀌면 다시 검사합니다. 자세한 기준은 [명세의 11절](docs/LESSONS.md#11-자동-정리)에 있습니다.
- 정리를 작업 세션에 끼워 넣지 않으려면 예약 정리(`/autolearn schedule`)를 씁니다. 교훈 폴더마다 담당 기기 한 대를 정하면, 그 기기가 정한 시각에 systemd 사용자 타이머나 launchd로 정리만 하는 pi를 따로 띄워 정리하고 종료합니다. 모델, 사고 수준, 주 모델이 사용량 소진 등으로 멈췄을 때 이어서 맡을 대체 모델, 깊이, 시간 제한을 고를 수 있고, 사람이 작업 중이면 미룹니다. 다른 기기는 정리 턴을 실행하지 않고, 세션을 시작할 때 지난 정리 결과를 한 줄로 알려 줍니다. autolearn이 꺼져 있으면(`/autolearn off`) 강제 실행(`schedule run`)과 임베딩 호출을 포함해 예약 정리가 실행되지 않고, `/autolearn status`의 `scheduled run:` 줄이 예약 실행 여부를 알려 줍니다.

- 설정은 `/autolearn setup` 화면에서 모두 고칠 수 있습니다. 첫 화면에 모든 항목과 현재 값이 나오고, 항목을 고르면 그 항목을 고친 뒤 다시 첫 화면으로 돌아옵니다.

UI가 없는 실행(print 모드, 서브에이전트)에서는 vault를 묻지 않습니다. 따라서 `rules`, `projects`, `defaultVault` 중 하나로 vault가 이미 정해진 프로젝트에서만 교훈 기능이 켜집니다(`defaultVault`가 없거나 `none`이고 규칙과 저장된 선택도 없으면 꺼집니다).

## 설정

설정 파일은 `~/.pi/agent/autolearn.json`입니다. pi의 agent 디렉터리를 `PI_CODING_AGENT_DIR`로 바꾸면 그 디렉터리의 `autolearn.json`을 읽습니다.

```json
{
  "enabled": true,
  "autoContinue": false,
  "autoTidy": true,
  "minToolCalls": 5,
  "compactCapture": true,
  "compactMinToolCalls": 10,
  "host": "laptop",
  "folder": "agent-lessons",
  "vaults": { "notes": "/home/me/Vaults/notes" },
  "rules": [
    { "prefix": "~/workspace/work/", "vault": "work-docs", "folder": "lessons", "exclusive": true }
  ],
  "defaultVault": "notes",
  "projects": { "/home/me/workspace/side-project": "notes", "/tmp": false },
  "projectTopics": { "/home/me/workspace/my-app-v2": "project-my-app" },
  "embeddingVaults": { "work-docs": false }
}
```

모든 키는 생략할 수 있습니다. `/autolearn setup`이 이 파일을 고칠 때는 다른 pi 프로세스와 겹치지 않도록 잠금 파일(`autolearn.json.lock`)을 잡고 씁니다. 기본으로 들어 있는 규칙은 없으므로, `rules`를 생략하면 모든 프로젝트에서 vault를 묻습니다. 확장은 이 파일을 다시 쓸 때 모르는 키를 지우지 않습니다. 각 키의 뜻은 [명세의 4절](docs/LESSONS.md#4-설정-piagentautolearnjson)에 있습니다.

vault는 Obsidian 설정 파일(macOS: `~/Library/Application Support/obsidian/obsidian.json`, Linux: `~/.config/obsidian/obsidian.json` 또는 Flatpak 경로)과 설정의 `vaults`에서 찾습니다. vault 이름은 경로의 마지막 디렉터리 이름입니다.

## 명령

```
/autolearn [status|setup|on|off|auto on|auto off|min <n>|compact [on|off|min <n>]|capture|vault [<name>|none|ask]|default [<name>|none]|reindex|scan|tidy [on|off]|schedule [status|set <key>=<value>…|owner <host>|run|log|install|off]|topic [<name>|default]|rename <from> <to>|group <prefix> <group> [<main>]|migrate-prefix]
```

- `status`: 프로젝트 루트, 적용되는 규칙, vault, 교훈 폴더, 주제 수, 교훈 수와 임베딩 서버 상태(`embedding:` 줄), 이 vault의 임베딩 전송 여부와 서버가 로컬인지 원격인지(`embedding send:` 줄), 설정의 문제(`config warning:` 줄)를 보여 줍니다. 기능이 꺼져 있으면 꺼진 이유를 보여 줍니다.
- `setup`: autolearn 설정을 한 화면에서 고칩니다. 항목은 `enabled`, `autoContinue`, `autoTidy`, `minToolCalls`, `compactCapture`, `compactMinToolCalls`, `host`, `folder`, `vaults`(추가, 경로 바꾸기, 삭제), `rules`(추가, 접두 경로·vault·폴더·`exclusive` 고치기, 삭제), 이 프로젝트의 vault, `defaultVault`, 이 프로젝트의 주제, 임베딩 전송(vault별 켜기·끄기와 보내는 내용·서버 위치 확인), 예약 정리(`/autolearn schedule` 마법사 열기)입니다. 임베딩 서버 주소와 켜기·끄기는 `/embedding setup`에서 설정합니다. 값은 설정 파일을 읽을 때와 같은 기준으로 검사하고, 맞지 않으면 이유를 보여 준 뒤 그 항목에 머무릅니다. 비워서 보내거나 `← 뒤로`를 고르면 바꾸지 않고 돌아오며, Esc는 설정 화면을 닫습니다. UI가 있는 세션에서만 쓸 수 있습니다.
- `on`, `off`: 확장 전체를 켜거나 끕니다.
- `auto on`, `auto off`, `min <n>`: 자동 캡처 턴과 그 기준이 되는 도구 호출 수를 바꿉니다.
- `compact on`, `compact off`, `compact min <n>`: 압축 직전 캡처와 그 기준이 되는 도구 호출 수를 바꿉니다.
- `capture`: 압축 직전 캡처 턴을 지금 실행합니다. pi의 `/compact`에는 캡처가 붙지 않으므로, 직접 압축하기 전에 씁니다.
- `default [<name>|none]`: 기본 vault를 보여 주거나 바꿉니다. `none`이면 새 프로젝트마다 묻습니다.
- `vault <name>`: 현재 프로젝트의 vault를 바꿉니다. `vault none`은 이 프로젝트에서 기록하지 않도록 하고, `vault ask`는 저장된 선택을 지우고 다시 묻습니다. 규칙으로 vault가 정해진 프로젝트에서는 바꿀 수 없습니다.
- `reindex`: `AUTOLEARN.md`를 다시 만듭니다. 새 목차 형식을 바로 적용할 때 씁니다.
- `scan`: 노트와 보관함에서 비밀 값처럼 보이는 글을 읽기만 하며 찾습니다. 파일, 교훈 번호, 곳, 종류만 보여 주고 제목·본문·값은 보여 주지 않으며, 아무것도 고치지 않습니다.
- `schedule`: 예약 정리를 단계별로 설정합니다(교훈 폴더, 담당 기기, 시각과 요일, 작업 중 미루기, 모델과 사고 수준, 깊이와 시간 제한). `schedule status|set <key>=<value>…|owner <host>|run|log|install|off`로 확인하거나 바꿉니다. 자세한 동작은 [명세의 13절](docs/LESSONS.md#13-예약-정리)에 있습니다.
- `topic [<name>|default]`: 이 프로젝트의 교훈을 모을 주제(또는 그룹 디렉터리) 이름을 보여 주거나 바꿉니다. 기본값은 `project-<저장소 폴더 이름>`이고, 설정의 `projectTopics`에 저장됩니다.
- `rename <from> <to>`, `group <prefix> <group> [<main>]`, `migrate-prefix`: 주제 이름을 바꿉니다. 겹치는 이름, 심볼릭 링크·하드 링크, 닫히지 않은 코드 펜스, 합칠 교훈이 없는 옛 보관함처럼 미리 알 수 있는 문제가 하나라도 있으면 아무것도 바꾸지 않습니다. 자세한 동작은 [명세의 8절](docs/LESSONS.md#8-자동-캡처-턴과-명령)에 있습니다.
- `tidy`: 정리 턴을 지금 실행합니다. 하루 간격과 지난번 검토 여부를 따지지 않습니다. `tidy on`, `tidy off`는 자동 정리를 켜거나 끕니다.

## 의미 검색 (임베딩 서버)

의미 검색을 사용하려면 [pi-embedding-gemma2](https://github.com/zerodice0/pi-embedding-gemma2) 확장을 먼저 설치해야 합니다. 서버 설치 방법은 제공 확장의 README를 참고하고, pi에서는 `/embedding setup`으로 서버 주소를 설정하고 연결을 확인하세요.

`lesson_search`는 서버가 응답하면 뜻이 가까운 교훈을 먼저 보여 줍니다. 교훈 901개로 비교했을 때(2026-12-07), 맞는 교훈이 첫 번째로 나온 비율은 단어 검색에서 55~72%, 의미 검색에서 95~100%였습니다. 두 방식을 섞은 결과는 의미 검색만 했을 때보다 나빠, 서버가 응답하면 두 방식을 섞지 않습니다. 제공 확장이 없거나 서버를 쓸 수 없거나 교훈 벡터가 아직 없으면 단어 검색으로 돌아가며, 결과의 첫 줄에 이유를 적습니다(`검색 방식: 단어 검색 (이유: …)`).

### 서버로 나가는 내용과 vault별 제어

- 검색할 때는 검색어만 보냅니다(`topic`과 `limit`은 이 기기에서 처리). 교훈 벡터를 계산할 때(검색 중, 백그라운드, 예약 정리)는 교훈의 제목, 주제 이름, 본문을 보냅니다. 메타 줄(날짜·프로젝트·호스트)과 다른 파일은 보내지 않습니다. 정리는 서버의 모델을 알아내려고 단어 `lesson` 하나도 보냅니다.
- 서버 주소가 루프백(`localhost`, `127.*`, `::1`)이면 로컬로, 그 밖의 주소는 원격으로 표시합니다. 원격이면 켜진 vault의 교훈 내용이 이 기기 밖으로 나갈 수 있습니다. 설정 화면의 「임베딩 전송」과 `/autolearn status`가 보내는 내용과 서버 위치를 보여 줍니다.
- `embeddingVaults`에서 vault를 `false`로 두면(설정 화면에서 vault를 고르면 바뀜) 그 vault의 검색, 자동·예약 정리, 정리 미리보기, 백그라운드 벡터 계산은 서버에 아무것도 보내지 않고 단어 검색만 씁니다. 이미 만든 벡터 캐시도 쓰지 않지만 파일을 지우지는 않습니다. 키가 없는 vault는 전처럼 켜져 있습니다.
- 같은 디렉터리를 가리키는 vault 이름(별칭) 중 하나라도 꺼져 있으면 모두 꺼지고, 디렉터리 경로를 키로 쓰면 그 아래 vault가 모두 꺼집니다. 설정은 요청마다 다시 읽으므로 바꾸면 다음 요청부터 적용됩니다. 설정 파일을 읽을 수 없으면 보내지 않습니다. vault 이름을 바꾸거나 지워서 어느 vault도 가리키지 않게 된 항목은 경고로 보여 주니, 새 이름으로 다시 끄세요.

### 벡터 캐시

- 교훈의 벡터는 vault 밖인 `~/.pi/agent/cache/autolearn-embeddings/<vault 경로의 sha256>.json`에 둡니다. vault 안에는 아무것도 쓰지 않으므로 Syncthing 등으로 공유하는 노트에 영향이 없습니다. 항목은 (모델, 문서 형식, 제목, 주제, 본문)의 sha256으로 찾기 때문에, 교훈을 추가·고치기·지우기·옮겨도 따로 처리하지 않아도 바뀐 교훈만 다시 계산합니다. 서버의 모델, 차원, 문서 형식이 바뀌면 캐시 파일을 버리고 새로 만듭니다.
- 검색할 때 벡터가 없거나 바뀐 교훈이 16개 이하이면 그 자리에서 계산합니다. 그보다 많으면 이번 검색은 단어 검색으로 답하고, 캐시는 백그라운드에서 채웁니다.
- 한 기기에서 한 vault의 캐시는 세션 하나만 만듭니다(`<해시>.build.lock`, 프로세스가 죽었거나 2분 넘게 갱신이 없으면 낡은 잠금으로 보고 넘겨받습니다). 서브에이전트(`PI_SUBAGENT_CHILD=1`)는 캐시를 만들지 않고, 이미 있는 벡터만 씁니다.

## 파일 안전성과 제약

- 확장은 교훈 폴더의 `topics/`·`archive/` 아래 노트(그룹 디렉터리 한 단계 포함), `AUTOLEARN.md`, `.autolearn-tidy.json`만 읽고 씁니다. 예외로, 0.6.0까지의 확장이 만든 `INDEX.md`와 목차의 동기화 충돌 사본(`AUTOLEARN.sync-conflict-*.md`, `INDEX.sync-conflict-*.md`)은 생성 머리말로 시작할 때만 목차를 다시 만들 때 지웁니다. 노트의 충돌 사본은 읽기만 하고 고치지 않습니다. vault 밖에서는 `~/.pi/agent/autolearn.json`(과 그 잠금 파일), `autolearn-local.json`, 벡터 캐시(`cache/autolearn-embeddings/`)를 쓰고, 예약 정리의 담당 기기에서만 타이머 파일(systemd 사용자 유닛이나 LaunchAgent)과 `~/.pi/agent/autolearn/*.log`를 씁니다. 교훈 폴더 바로 아래에 있는 다른 파일(예: 사람이 관리하는 `lessons/index.md` 같은 목차 노트)은 읽지도 고치지도 않습니다. 쓰는 동안에만 교훈 폴더 안에 `.autolearn-locks/<호스트 이름>.lock`(잠금 디렉터리)을 만들고, 끝나면 지웁니다.
- 교훈 폴더가 vault 밖으로 해석되거나, `topics/`가 심볼릭 링크이거나, 노트 파일이 심볼릭 링크·hard link·일반 파일이 아닌 경우에는 기록을 거부하고 검색에서도 제외합니다.
- 파일을 갱신할 때는 임시 파일에 쓴 뒤 원본과 교체합니다. `lesson_record`, 주제 이름 변경, 목차 재생성, `.autolearn-tidy.json` 갱신은 읽기부터 쓰기까지 같은 폴더 잠금(`<교훈 폴더>/.autolearn-locks/<호스트 이름>.lock`)을 사용합니다. 잠금 위치는 교훈 폴더와 기기의 호스트 이름만으로 정해지므로, `HOME`이나 `PI_CODING_AGENT_DIR`이 달라도 같은 폴더를 쓰는 같은 기기의 프로세스(세션, 예약 정리, 서브에이전트)는 서로를 기다립니다. 살아 있는 프로세스의 잠금은 오래됐다는 이유만으로 빼앗지 않고, 주인이 죽었고 20초 넘게 갱신이 없을 때만 넘겨받습니다. 60초 안에 잡지 못하면 아무것도 쓰지 않고 오류를 알립니다. `.autolearn-locks`나 잠금 경로가 심볼릭 링크이거나, 소유자 파일이 일반 파일이 아닌 잠금은 읽거나 지우지 않고 같은 방식으로 실패합니다. 이 잠금은 한 기기 안의 프로세스를 위한 것입니다. 여러 기기가 동기화로 같은 폴더를 쓰면 지금처럼 충돌 사본과 경고로 남습니다. 잠금을 사용하지 않는 이전 버전이나 Obsidian, 동기화 도구가 파일을 바꾸는 것은 막지 못합니다.
- 기존 파일을 덮어쓸 때는 대상 파일의 접근 권한을 유지합니다. 노트를 새 경로로 옮기거나 보관함과 목차를 처음 만들 때는 원본 노트보다 권한을 넓히지 않습니다. 하드 링크가 둘 이상인 파일은 교체하지 않습니다.
- 확인과 쓰기 사이에 다른 프로세스가 디렉터리를 심볼릭 링크로 바꾸는 공격은 막지 않습니다. vault 디렉터리는 사용자가 신뢰하는 위치라고 가정합니다.
- 손으로 고친 노트에 닫히지 않은 코드 펜스나 frontmatter가 있거나 `# <topic>` 앞에 다른 글이 있으면, 내용을 잃지 않도록 그 노트에는 기록하지 않습니다.

## 설치와 개발

의미 검색을 계속 쓰려면 pi-autolearn을 0.15.0으로 갱신하기 전에 [pi-embedding-gemma2](https://github.com/zerodice0/pi-embedding-gemma2)를 먼저 설치하세요. 제공 확장이 없으면 단어 검색으로 돌아갑니다.

개발하는 기기에서는 `~/.pi/agent/settings.json`의 `packages`에 이 체크아웃 경로를 추가합니다.

다른 기기에서는 `packages`에 git 소스를 넣고 `pi update`로 받습니다. 로컬 클론을 따로 두고 merge하지 않습니다.

```jsonc
"packages": ["ssh://<개발 기기>/<체크아웃 경로>/pi-autolearn"]   // GitHub에 둔다면 "git:github.com/<owner>/pi-autolearn"
```

- 배포: 커밋을 main에 두고 원본 체크아웃이 main에 있는 상태에서, 각 기기가 `pi update --extensions`(모든 확장) 또는 `pi update <소스>`(이 확장만)를 실행합니다. ssh 소스는 원본 체크아웃의 HEAD를 가져가므로 다른 브랜치를 체크아웃해 두면 그 브랜치가 퍼집니다. 의존성 설치도 pi가 합니다.
- 확인: `(echo '{"id":"1","type":"get_commands"}'; sleep 10) | pi --mode rpc --no-session`에서 `autolearn` 명령의 `sourceInfo.path`가 `~/.pi/agent/git/...` 아래인지 봅니다.
- git 소스에 닿지 않는 기기에는 `pi update`로 받은 사본에서 `git -C ~/.pi/agent/git/<소스 경로> archive HEAD | ssh <기기> 'tar -x -C <설치 경로>'`로 복사하고, 그 기기의 `packages`에는 설치 경로를 넣습니다. git 체크아웃이 아니므로 아래 갱신 알림은 그 기기에서 나오지 않습니다.
- 실행 중인 pi는 확장을 다시 읽지 않습니다. 체크아웃이 세션이 읽은 커밋보다 앞서면 입력창 위에 `updated on disk, /reload to use: pi-autolearn <읽은 커밋>→<현재 커밋>`이 나오며(`updates.ts`, pi-team과 같은 파일), 그때 `/reload`합니다.

```sh
npm install
npm run typecheck   # tsc
bun test            # tests/*.test.ts
pi -ne -e ./index.ts   # 이 확장만 불러와서 실행
```

순수 로직은 `lessons.ts`에 있고, pi와 연결하는 코드는 `index.ts`에 있습니다. `embedding-link.ts`는 pi 이벤트 버스로 [pi-embedding-gemma2](https://github.com/zerodice0/pi-embedding-gemma2)의 API를 찾습니다. `semantic.ts`는 의미 검색과 벡터 캐시, `setup.ts`는 `/autolearn setup` 화면입니다. `scripts/`는 검색 품질 측정 도구입니다(위의 「검색 품질 측정」).

## 검색 품질 측정 (`scripts/search-probe.ts`)

의미 검색이 실제로 잘 동작하는지 pi 세션 로그로 재는 도구입니다. bun으로 실행하며 하위 명령은 셋입니다.

```sh
bun scripts/search-probe.ts collect --hosts hostA,hostB      # 이 기기와 ssh 기기의 세션 로그에서 lesson_search 호출을 모읍니다
bun scripts/search-probe.ts report                           # 운영 지표와 재질의율·사용률을 출력합니다
bun scripts/search-probe.ts replay --sample 100 --judge-model <provider/model>   # 예전 검색어로 두 방식을 눈가림 판정합니다
```

- `collect`: `~/.pi/agent/sessions`와 `--hosts`로 준 기기(ssh, BatchMode)의 세션 로그를 읽습니다. 기기에서는 `lesson_search` 호출이 든 파일만 gzip tar로 받아 오고, 받은 파일은 데이터 폴더 안의 `tmp-sessions/`에 풀고 읽은 뒤(실패하거나 SIGINT·SIGTERM으로 멈춰도, 다음 실행을 시작할 때도) 지웁니다. `--since`는 `2026-11-01T00:00:00Z`처럼 Z나 `+09:00` 오프셋이 붙은 시각만 받습니다. `--dir [이름=]<경로>`로 이미 내려받은 세션 폴더도 읽을 수 있습니다. 호출마다 기기, 세션 파일, cwd, 시각, 검색어, topic, limit, 검색 방식(의미 검색, 이유가 있는 단어 검색, 0.14.0 이전), 지연 시간, 결과 제목과 본문, 다음 사용자 메시지 전까지의 어시스턴트 글과 도구 호출을 `events.jsonl`에 남깁니다. 닿지 않는 기기는 건너뛰고 `hosts.json`에 이유를 적습니다.
- `report`: (a) 기기별·전체 검색 방식 비율, 단어 검색으로 물러난 이유, 의미 검색과 단어 검색의 지연 p50·p95, (b) 재질의율, (c) 사용률을 0.14.0 이전과 이후로 나눠 보여 줍니다. (b)와 (c)는 약한 신호입니다. 재질의가 첫 결과가 쓸모없었다는 뜻일 수도 있고 다른 주제를 찾는 것일 수도 있으며, 사용률은 제목이나 본문의 코드 조각이 이후 글에 나온 정도만 봅니다. 0.14.0 이전/이후는 기기마다 이름표가 붙은 첫 답의 시각으로 나누고, 오류와 vault가 없을 때의 답은 따로 셉니다. 출력에는 양쪽의 호출 수와, 호출마다 다른 호출의 결과를 짝지어 잰 우연 기준선이 함께 나옵니다. 95% 신뢰구간은 호출이 세션별로 몰려 있어 실제보다 좁습니다.
- `replay`: 0.14.0 이전 검색어에서 고정 시드로 `--sample`개(기본 100)를 뽑아, 이 기기에서 vault를 찾을 수 있는 것만 현재 vault에서 두 방식으로 다시 검색합니다. 판정 모델(`--judge-model <provider/model>`, 필수이며 기본값이 없습니다)이 `pi --no-session -p`로 검색어당 한 번, 어느 방식인지 모르는 채 두 목록의 제목과 짧은 본문을 보고 더 나은 쪽, 비김, 둘 다 빗나감을 고릅니다. 목록 순서는 무작위이고, 호출이 실패하면 한 번 다시 시도합니다. 결과는 승·무·둘 다 빗나감의 수와 95% 신뢰구간으로 출력하고, 판정 전체를 `judgements.jsonl`에 저장합니다. 벡터 캐시와 임베딩 상태는 데이터 폴더 안의 따로 둔 agent 폴더에 쓰며, 실제 `autolearn.json`과 `embedding.json`은 읽기만 합니다. `PI_EMBEDDING_GEMMA2_DIR`에 제공 확장의 체크아웃을 지정할 수 있습니다. 환경 변수가 없으면 저장소의 형제 디렉터리 `../pi-embedding-gemma2`를 찾습니다. 제공 확장이 없으면 단어 검색만 실행하고 두 방식을 비교하지 않았다고 알립니다.
- 호스트 이름, 모델, 경로는 모두 인자로 받습니다. 데이터에는 실제 검색어가 들어 있으므로 `--out`(기본 `~/.cache/search-probe-data`)이 저장소 안이면 거부합니다. `events.jsonl`에는 도구 인자(명령, 파일 내용, 경로)가 남을 수 있습니다. 흔한 토큰 모양은 `[REDACTED]`로 바꾸지만 보장하지는 않으므로 데이터 폴더를 비공개로 두세요. 자세한 내용은 [명세의 15절](docs/LESSONS.md#15-검색-품질-측정-도구)에 있습니다.

## 다음 버전에서 바뀐 점 (정리 실행의 안전)

- `/autolearn off`(`enabled: false`)이거나 설정을 읽을 수 없으면 예약 정리가 시작하지 않습니다. `--autolearn-tidy-now`와 `schedule run`으로 강제해도 마찬가지이고, 임베딩 서버에도 묻지 않습니다. `/autolearn status`에 폴더마다 `scheduled run:` 줄이 생겨 예약 실행이 되는지 보여 줍니다.
- 검토 항목(`reviewed`)은 정리가 실제로 성공한 뒤에만 확정합니다. 전에는 시작할 때 적어서, 모델 오류로 실패한 실행의 항목이 다음 실행에서 「정리할 것 없음」으로 처리됐습니다. 이제 오류·중단·시간 초과·종료·비정상 종료는 항목을 그대로 두어 다시 시도합니다(자동 정리는 1시간 뒤부터).
- 정리를 시작할 때 `.autolearn-tidy.json`에 식별자가 있는 진행 표시(`running`)를 적습니다. 폴더 잠금 안에서 최신 상태로 다시 판단하므로, 같은 기기에서 동시에 시작한 두 정리(첫 메시지 두 번, 두 프로세스, 자동·수동·예약)는 하나만 실행됩니다. 오래 걸리는 모델 처리 중에도 일반 기록은 막히지 않습니다. 다른 기기와는 동기화 지연 안에서 겹칠 수 있습니다([명세의 11절](docs/LESSONS.md#11-자동-정리)).

## 0.16.0에서 바뀐 점

- 자동 정리와 예약 정리가 비슷한 교훈 쌍을 뜻으로도 찾습니다. 임베딩 서버를 쓸 수 있으면, 서로에게 가장 가까운 교훈이고 코사인이 0.88 이상인 쌍을 단어로 찾은 쌍에 더합니다. 표현이 달라 단어를 거의 공유하지 않는 중복을 찾고, 정리 알림에는 `similar (0.18, meaning 0.90)`처럼 두 점수를 함께 적습니다. 서버가 없으면 전처럼 단어로만 찾습니다. `add`의 중복 검사는 바뀌지 않았습니다.
- 정리 한 번에 보여 주는 쌍의 수(12개, 예약 정리는 깊이에 따라 12·30·100개)에 이미 검토한 쌍을 세지 않습니다. 전에는 검토한 쌍이 자리를 차지해 그 뒤의 쌍이 영영 올라오지 않을 수 있었습니다.
- 정리를 시작할 때, 이번에 찾지 못했어도 두 교훈이 그대로인 검토한 쌍은 검토한 것으로 남깁니다. `/autolearn tidy`는 비슷한 쌍 가운데 아직 검토하지 않은 것만 보여 줍니다.
- 예약 정리의 타이머가 임베딩 제공 확장도 함께 싣습니다(등록하는 세션에 실려 있을 때. 경로는 `autolearn-local.json`에 기억해 두어 제공 확장 없이 시작한 세션도 빼지 않습니다). 이미 등록된 타이머는 담당 기기에서 0.16.0으로 새 세션을 시작하면 바뀝니다.
- 예약 정리는 캐시에 없는 교훈 벡터를 그 자리에서 채우고, 어느 방식으로 찾았는지 로그에 남깁니다. 작업 세션의 정리는 기다리지 않고 백그라운드에서 캐시를 채운 뒤 다음 정리부터 씁니다.

## 0.15.0에서 바뀐 점

- 의미 검색을 계속 쓰려면 이 버전으로 갱신하기 전에 [pi-embedding-gemma2](https://github.com/zerodice0/pi-embedding-gemma2)를 먼저 설치하세요. 제공 확장이 없으면 단어 검색으로 돌아갑니다. 이전에 만든 교훈 벡터 캐시는 그대로 사용합니다.
- `limit`을 주지 않았을 때의 결과 수를 8개에서 5개로 줄였습니다(단어 검색과 의미 검색 모두). `limit`을 주면 전과 같이 그 수를 따르며 최대 20개입니다. 환경 변수 `PI_CTX_LESSON_LIMIT=0`이면 전의 기본값 8개로 돌아갑니다(1~20의 정수를 주면 그 수가 기본값이 되고, 음수·소수·20 초과처럼 그 밖의 값은 오타로 보고 5개를 씁니다).
- 호출마다 `pi.appendEntry("ctx-probe", ...)`로 `lesson-search` 기록을 세션에 남깁니다(모델 컨텍스트에는 들어가지 않습니다). 필드는 `v`, `item`, `toolCallId`, `requestedLimit`(주지 않았으면 null), `returned`, `returnedChars`, `oldDefaultChars`(`limit`을 주지 않았을 때만, 전의 기본값 8개였다면 돌려줬을 출력의 글자 수)입니다.

## 0.14.1에서 바뀐 점

- `lesson_search`의 `topic`과 `limit`을 다듬었습니다. 모델이 생략한 인자를 문자열 `"null"`로 채워도 `topic`은 비운 것으로(`null`·`undefined`·`none`, 대소문자와 앞뒤 공백 무시), `limit`은 기본값(8)으로 읽습니다. 전에는 `"null"`을 그 이름의 주제로 읽어 항상 빈 결과를 냈습니다.
- `null`, `none`, `undefined`는 예약된 주제 이름입니다. 위 검색 규칙 때문에 이 이름의 주제는 검색할 수 없으므로 `lesson_record`의 `add`·`move`와 `/autolearn` 이름 바꾸기·묶기는 이 이름(과 이 이름의 그룹)으로 새로 만들지 않고 이유를 알려 줍니다. 예전에 만든 노트는 그대로 옮기거나 지울 수 있습니다.
- 검색 품질을 재는 도구 `scripts/search-probe.ts`를 추가했습니다(위 「검색 품질 측정」). `--judge-model`은 필수이고 `--since`는 시간대가 있는 시각만 받으며, 풀어 둔 세션은 데이터 폴더 안에 두었다가 지웁니다.

## 0.14.0에서 바뀐 점

- `lesson_search`에 의미 검색을 추가했습니다. 임베딩 서버(`server/`)를 켜 두면 뜻이 가까운 순서로 찾고, 서버가 없으면 이유를 첫 줄에 적어 단어 검색으로 답합니다.
- `/autolearn setup`을 추가했습니다. 설정 파일의 모든 항목과 임베딩 검색을 한 화면에서 고칩니다.
- `autolearn.json`을 쓸 때 프로세스 사이의 잠금을 잡습니다. 잠금을 모르는 이전 버전과는 서로를 막지 않습니다.
- `/autolearn status`에 임베딩 서버 상태 줄이 생겼습니다.

## 0.13.0에서 바뀐 점

- 예약 정리에 대체 모델(`fallback`)을 추가했습니다. 정리 중 주 모델이 사용량 소진, 요청 한도, 과부하, 인증, 연결 오류로 멈추면 같은 실행을 대체 모델로 이어서 끝냅니다. 요청 자체가 잘못된 오류(400 등)는 넘기지 않습니다. 마법사의 모델 단계나 `schedule set fallback=<provider/id[:level]>`로 정합니다.
- 실행 기록과 세션 시작 알림에 대체 모델로 넘어간 사실과 이유가 나옵니다.
- 0.12.0은 마법사로 설정을 다시 저장할 때 대체 모델 항목을 지웁니다. 대체 모델을 쓰는 vault는 그 vault를 쓰는 모든 기기를 0.13.0 이상으로 올립니다.

## 0.12.0에서 바뀐 점

- 예약 정리를 추가했습니다. `/autolearn schedule` 마법사로 교훈 폴더마다 담당 기기, 시각, 요일, 모델, 사고 수준, 깊이, 시간 제한을 정합니다. 담당 기기는 다른 기기에서도 `schedule owner <host>`로 지정할 수 있고, 새 담당 기기에서 pi를 열면 타이머를 등록할지 묻습니다.
- 설정과 실행 기록은 교훈 폴더의 `.autolearn-tidy.json`에 있어 모든 기기가 함께 봅니다. 0.11.0까지의 확장은 이 파일을 통째로 다시 써서 설정을 지우므로, 예약 정리를 켜기 전에 그 vault를 쓰는 모든 기기를 0.12.0 이상으로 올립니다. 이 기기의 최근 프롬프트와 알린 실행 기록은 `~/.pi/agent/autolearn-local.json`에 둡니다.

## 0.11.0에서 바뀐 점

- `lesson_record`의 `add`가 기록하기 전에 모든 주제의 교훈과 내용을 비교합니다. 비슷한 교훈이 있으면 기록하지 않고 후보를 보여 주며, 다른 교훈이면 `force: true`로 다시 추가합니다. 검색 표현이 달라 기존 교훈을 못 찾고 새로 쌓던 문제를 막습니다.
- `replace`에 `newTitle`을 추가했습니다. 규칙이 바뀌었을 때 옛 교훈을 남기고 새 제목으로 추가하지 않아도 됩니다. `replace`는 처음 기록한 프로젝트와 호스트를 메타 줄에 그대로 두고, 정리 턴에서는 날짜도 그대로 둡니다.
- 자동 정리가 제목만이 아니라 본문의 단어도 비교합니다. 기준은 실제로 정리한 중복 교훈으로 다시 잡았습니다. 지난 정리에서 검토한 쌍도 교훈이 바뀌면 다시 검사하고, 업데이트한 뒤에는 모든 쌍을 한 번 다시 봅니다.
- `lesson_search`가 일부 검색어만 들어 있는 교훈도 순위를 매겨 보여 줍니다.
- 프롬프트의 주제 목록이 공통 주제를 모두 보여 줍니다. 여러 프로젝트가 쓰는 도구의 교훈은 공통 주제에 기록하라고 안내합니다.

## 0.10.0에서 바뀐 점

- 목차를 내용이 바뀔 때만 씁니다. 세션 시작과 프롬프트 때 다른 호스트가 기록한 노트를 목차에 반영하므로, 여러 호스트가 공유하는 vault에서는 `AUTOLEARN.md`를 동기화에서 뺄 수 있습니다.
- 목차의 동기화 충돌 사본을 자동으로 지웁니다.
- 노트의 동기화 충돌 사본을 세션 시작 알림, `lesson_record` 결과, `/autolearn status`에서 경고합니다. 사본에만 있는 교훈 제목도 보여 줍니다.

## 0.9.0에서 바뀐 점

- 압축 직전 캡처를 추가했습니다. 압축하는 확장이 `pi.events`의 `compaction:gate`로 물으면, 캡처 턴을 먼저 실행하도록 압축을 한 번 미룹니다. 실행 중인 작업은 캡처가 끝난 뒤 이어 갑니다.
- 설정 `compactCapture`, `compactMinToolCalls`와 명령 `/autolearn compact`, `/autolearn capture`를 추가했습니다.

## 0.8.0에서 바뀐 점

- 기본 vault(`defaultVault`)를 추가했습니다. 처음 한 번 물은 vault를 기본값으로 저장해, 새 저장소나 git이 아닌 폴더에서 pi를 열 때마다 다시 묻던 문제를 없앴습니다.
- 이전 설정처럼 `defaultVault`가 없어도, `projects`에 저장된 vault가 한 가지뿐이면 그 vault를 기본값으로 씁니다. 따라서 업데이트한 뒤 더 묻지 않습니다.

## 0.7.0에서 바뀐 점

- 목차 파일 이름을 `INDEX.md`에서 `AUTOLEARN.md`로 바꿨습니다. vault에 있는 다른 문서와 이름으로 구분하기 위해서입니다.
- 목차를 다시 만들 때 0.6.0까지의 확장이 만든 `INDEX.md`를 지웁니다. 생성 머리말로 시작하지 않는 `INDEX.md`는 사람이 쓴 문서로 보고 그대로 둡니다.
- 여러 기기가 같은 vault를 동기화한다면 모든 기기를 함께 갱신합니다. 옛 버전이 남은 기기는 `INDEX.md`를 계속 다시 만듭니다. 갱신한 뒤 `/autolearn reindex`를 실행하면 바로 새 이름으로 바뀝니다.

## 0.6.0에서 바뀐 점

- 프로젝트 주제의 접두사를 약어 `proj-` 대신 `project-`로 씁니다. 기본 이름은 `project-<저장소 폴더 이름>`입니다.
- 이행 기간에는 `proj-*` 주제도 프로젝트 주제로 봅니다. vault에 옛 이름만 있는 프로젝트는 옛 이름을 계속 써서 교훈이 두 이름으로 갈라지지 않습니다.
- `/autolearn rename`, `group`, `migrate-prefix`로 주제 이름을 한 번에 바꿉니다. 기존 vault는 `/autolearn migrate-prefix`로 `project-`로 옮깁니다.

## 0.5.0에서 바뀐 점

- 주제를 그룹 디렉터리 한 단계로 나눌 수 있습니다(`project-my-app/device` → `topics/project-my-app/device.md`). 검색, 기록, 프롬프트, INDEX.md와 자동 정리가 모두 하위 주제를 다룹니다.
- `projectTopics` 설정과 `/autolearn topic`으로 저장소마다 프로젝트 주제 이름을 정합니다. 프롬프트는 그 프로젝트의 하위 주제를 맨 앞에 보여 주고, 알맞은 하위 주제에 기록하도록 안내합니다.
- 모델이 `description`이나 `toTopic`에 `"null"` 같은 글자를 넘기면 주지 않은 것으로 봅니다. 이 값 때문에 주제 설명이 `null`로 덮이던 문제를 고쳤습니다.

## 0.4.0에서 바뀐 점

- 자동 정리 턴(`autoTidy`)과 `/autolearn tidy`를 추가했습니다. 자동 정리는 기본으로 켜져 있습니다.
- `lesson_record`에 `move`를 추가했고, 지운 교훈은 `archive/`에 남깁니다. 교훈이 모두 빠진 주제 노트는 지웁니다.
- `INDEX.md`는 모든 교훈 제목 대신 최근 교훈 15개와 주제 표를 보여 줍니다. 이미 있는 vault는 `/autolearn reindex`로 바로 바꿀 수 있습니다.

## 0.3.0에서 바뀐 점

기본으로 들어 있던 규칙을 없앴습니다. 이전 버전의 기본 규칙에 기대고 있었다면, 같은 규칙을 설정의 `rules`에 직접 적습니다.

## v1에서 바뀐 점

v1의 `manage_skill`과 `learn` 도구, managed-skills 스킬 경로 등록, `learned.md` 주입은 제거했습니다. 기존 `~/.pi/agent/managed-skills`와 `~/.pi/agent/memories` 디렉터리는 지우지 않으므로 필요하면 직접 정리합니다.

## 라이선스

MIT
