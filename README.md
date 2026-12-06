# pi-autolearn

pi-autolearn은 에이전트가 작업 중에 알게 된 교훈을 Obsidian vault 안의 Markdown 노트에 기록하는 pi 확장입니다. 노트 형식과 동작은 [교훈 저장 형식과 확장 동작 (v2)](docs/LESSONS.md)에서 정합니다.

## 동작

- 프로젝트마다 교훈을 기록할 vault를 정합니다. 규칙(`rules`)에 맞는 프로젝트는 규칙이 정한 vault를 쓰고, 나머지 프로젝트는 기본 vault(`defaultVault`)를 씁니다. 기본 vault가 없을 때만 처음 한 번 묻고, 고른 값을 `defaultVault`에 저장해 다시 묻지 않습니다. 특정 프로젝트만 다른 vault를 쓰거나 기록하지 않으려면 `/autolearn vault`로 정하고, 그 값은 `projects`에 저장됩니다.
- 교훈은 `<vault>/<folder>/topics/<topic>.md`에 주제별로 모입니다. 큰 주제는 `topics/<group>/<name>.md` 하위 주제로 나눠 폴더 하나에 묶을 수 있습니다(주제 이름 `<group>/<name>`). 확장은 기록할 때마다 사람이 읽는 목차인 `<vault>/<folder>/AUTOLEARN.md`를 다시 만듭니다. 목차에는 최근 교훈 15개와 공통·프로젝트 주제 표만 들어가므로, 교훈이 늘어도 목차는 주제 수만큼만 커집니다.
- 여러 호스트가 Syncthing 등으로 vault를 공유하면 `<folder>/AUTOLEARN.md`를 동기화에서 빼세요(각 호스트의 `.stignore`에 `lessons/AUTOLEARN.md`처럼 교훈 폴더 경로로 추가). 목차는 각 호스트가 세션 시작과 프롬프트 때 노트에서 다시 만들고, 내용이 바뀔 때만 씁니다. 남아 있는 목차 충돌 사본(`AUTOLEARN.sync-conflict-*.md`, `INDEX.sync-conflict-*.md`)은 확장이 지웁니다. 노트의 충돌 사본은 지우지 않고 경고만 합니다. 자세한 내용은 [명세의 10절](docs/LESSONS.md#10-autolearnmd)에 있습니다.
- 지운 교훈은 `<vault>/<folder>/archive/<topic>.md`에 남습니다. 보관함은 검색, 주제 목록과 목차에 나오지 않습니다.
- 시스템 프롬프트에는 교훈 폴더 경로, 짧은 지침, 주제 목록만 넣습니다. 이 내용은 3,000자를 넘지 않습니다. 교훈 본문은 에이전트가 필요할 때 검색해서 읽습니다. 주제 목록은 현재 프로젝트의 주제, 모든 공통 주제, 다른 프로젝트의 주제 순서입니다. 공통 주제는 자리가 모자라면 설명을 줄여서라도 모두 보여 주므로, 교훈이 적은 공통 주제도 목록에서 빠지지 않습니다.
- 교훈 기능이 켜진 프로젝트에서만 다음 도구가 활성화됩니다.
  - `lesson_search { query, topic?, limit? }`: 교훈 폴더의 노트에서 검색어가 들어 있는 교훈을 찾습니다. 모든 검색어가 들어 있는 교훈을 먼저 보여 주고, 일부 검색어만 들어 있는 교훈을 그 뒤에 보여 줍니다. 검색어 없이 `topic`만 주면 그 주제의 제목 목록을 돌려줍니다.
  - `lesson_record { action: "add" | "replace" | "delete" | "move", topic, title, body?, description?, toTopic?, newTitle?, force? }`: 교훈을 추가하거나 고치거나 지우거나 다른 주제로 옮깁니다. 사용자 승인을 기다리지 않습니다. 교훈이 모두 빠진 주제 노트는 지웁니다.
    - `add`는 모든 주제에서 내용이 비슷한 교훈(드문 단어를 함께 쓰는 교훈, 제목까지 비슷하면 기준이 낮아집니다)을 찾으면 기록하지 않고 그 교훈들을 보여 줍니다. 에이전트는 그중 하나를 `replace`로 고치거나, 다른 교훈이라고 판단하면 `force: true`로 다시 추가합니다.
    - `replace`는 `newTitle`로 제목도 바꿀 수 있습니다. 메타 줄의 날짜는 새로 쓰지만, 처음 기록한 프로젝트와 호스트는 그대로 둡니다.
- `autoContinue`를 켜면, 도구 호출이 `minToolCalls` 이상인 실행이 끝날 때 교훈을 정리하는 캡처 턴을 한 번 실행합니다. 캡처 턴에서는 두 교훈 도구만 쓸 수 있습니다.
- 압축하는 확장(handoff.ts, pi-team 등)이 `compaction:gate` 신호를 보내면, 압축하기 직전에 캡처 턴을 한 번 실행해 곧 요약될 구간의 교훈을 기록합니다(`compactCapture`, 기본값 켜짐). 직전 캡처 뒤에 도구 호출이 `compactMinToolCalls`(기본 10) 이상 있을 때만 실행하고, 작업 도중이면 캡처가 끝난 뒤 원래 작업을 이어 갑니다. 신호 형식은 [명세의 12절](docs/LESSONS.md#12-압축-직전-캡처)에 있습니다.
- 교훈을 줄이는 일은 사람의 승인 없이 자동으로 합니다(`autoTidy`, 기본값 켜짐). 확장은 24KB를 넘는 노트, 내용이 비슷한 교훈 쌍, 오래 자라지 않은 작은 공통 주제를 찾습니다. 찾은 항목이 있으면 실행이 끝날 때 정리 턴을 한 번 실행하고, 에이전트가 두 교훈 도구로 합치거나 나누거나 옮깁니다. 같은 교훈 폴더에서는 모든 세션과 호스트를 합쳐 하루에 한 번까지만 실행하고, 지난번에 검토한 항목만 남았으면 실행하지 않습니다. 검토한 쌍이라도 둘 중 한 교훈이 바뀌면 다시 검사합니다. 자세한 기준은 [명세의 11절](docs/LESSONS.md#11-자동-정리)에 있습니다.
- 정리를 작업 세션에 끼워 넣지 않으려면 예약 정리(`/autolearn schedule`)를 씁니다. 교훈 폴더마다 담당 기기 한 대를 정하면, 그 기기가 정한 시각에 systemd 사용자 타이머나 launchd로 정리만 하는 pi를 따로 띄워 정리하고 종료합니다. 모델, 사고 수준, 주 모델이 사용량 소진 등으로 멈췄을 때 이어서 맡을 대체 모델, 깊이, 시간 제한을 고를 수 있고, 사람이 작업 중이면 미룹니다. 다른 기기는 정리 턴을 실행하지 않고, 세션을 시작할 때 지난 정리 결과를 한 줄로 알려 줍니다.

UI가 없는 실행(print 모드, 서브에이전트)에서는 vault를 묻지 않습니다. 따라서 `projects`나 `rules`로 vault가 이미 정해진 프로젝트에서만 교훈 기능이 켜집니다.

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
  "projectTopics": { "/home/me/workspace/my-app-v2": "project-my-app" }
}
```

모든 키는 생략할 수 있습니다. 기본으로 들어 있는 규칙은 없으므로, `rules`를 생략하면 모든 프로젝트에서 vault를 묻습니다. 확장은 이 파일을 다시 쓸 때 모르는 키를 지우지 않습니다. 각 키의 뜻은 [명세의 4절](docs/LESSONS.md#4-설정-piagentautolearnjson)에 있습니다.

vault는 Obsidian 설정 파일(macOS: `~/Library/Application Support/obsidian/obsidian.json`, Linux: `~/.config/obsidian/obsidian.json` 또는 Flatpak 경로)과 설정의 `vaults`에서 찾습니다. vault 이름은 경로의 마지막 디렉터리 이름입니다.

## 명령

```
/autolearn [status|on|off|auto on|auto off|min <n>|compact [on|off|min <n>]|capture|vault [<name>|none|ask]|default [<name>|none]|reindex|tidy [on|off]|schedule [status|set <key>=<value>…|owner <host>|run|log|install|off]|topic [<name>|default]|rename <from> <to>|group <prefix> <group> [<main>]|migrate-prefix]
```

- `status`: 프로젝트 루트, vault, 교훈 폴더, 주제 수, 교훈 수를 보여 줍니다. 기능이 꺼져 있으면 꺼진 이유를 보여 줍니다.
- `on`, `off`: 확장 전체를 켜거나 끕니다.
- `auto on`, `auto off`, `min <n>`: 자동 캡처 턴과 그 기준이 되는 도구 호출 수를 바꿉니다.
- `compact on`, `compact off`, `compact min <n>`: 압축 직전 캡처와 그 기준이 되는 도구 호출 수를 바꿉니다.
- `capture`: 압축 직전 캡처 턴을 지금 실행합니다. pi의 `/compact`에는 캡처가 붙지 않으므로, 직접 압축하기 전에 씁니다.
- `default [<name>|none]`: 기본 vault를 보여 주거나 바꿉니다. `none`이면 새 프로젝트마다 묻습니다.
- `vault <name>`: 현재 프로젝트의 vault를 바꿉니다. `vault none`은 이 프로젝트에서 기록하지 않도록 하고, `vault ask`는 저장된 선택을 지우고 다시 묻습니다. 규칙으로 vault가 정해진 프로젝트에서는 바꿀 수 없습니다.
- `reindex`: `AUTOLEARN.md`를 다시 만듭니다. 새 목차 형식을 바로 적용할 때 씁니다.
- `schedule`: 예약 정리를 단계별로 설정합니다(교훈 폴더, 담당 기기, 시각과 요일, 작업 중 미루기, 모델과 사고 수준, 깊이와 시간 제한). `schedule status|set <key>=<value>…|owner <host>|run|log|install|off`로 확인하거나 바꿉니다. 자세한 동작은 [명세의 13절](docs/LESSONS.md#13-예약-정리)에 있습니다.
- `topic [<name>|default]`: 이 프로젝트의 교훈을 모을 주제(또는 그룹 디렉터리) 이름을 보여 주거나 바꿉니다. 기본값은 `project-<저장소 폴더 이름>`이고, 설정의 `projectTopics`에 저장됩니다.
- `rename <from> <to>`, `group <prefix> <group> [<main>]`, `migrate-prefix`: 주제 이름을 바꿉니다. 겹치는 이름이 하나라도 있으면 아무것도 바꾸지 않습니다. 자세한 동작은 [명세의 8절](docs/LESSONS.md#8-자동-캡처-턴과-명령)에 있습니다.
- `tidy`: 정리 턴을 지금 실행합니다. 하루 간격과 지난번 검토 여부를 따지지 않습니다. `tidy on`, `tidy off`는 자동 정리를 켜거나 끕니다.

## 파일 안전성과 제약

- 확장은 교훈 폴더의 `topics/`·`archive/` 아래 노트(그룹 디렉터리 한 단계 포함), `AUTOLEARN.md`, `.autolearn-tidy.json`만 읽고 씁니다. 예외로, 0.6.0까지의 확장이 만든 `INDEX.md`와 목차의 동기화 충돌 사본(`AUTOLEARN.sync-conflict-*.md`, `INDEX.sync-conflict-*.md`)은 생성 머리말로 시작할 때만 목차를 다시 만들 때 지웁니다. 노트의 충돌 사본은 읽기만 하고 고치지 않습니다. vault 밖에서는 `~/.pi/agent/autolearn.json`과 `autolearn-local.json`을 쓰고, 예약 정리의 담당 기기에서만 타이머 파일(systemd 사용자 유닛이나 LaunchAgent)과 `~/.pi/agent/autolearn/*.log`를 씁니다. 교훈 폴더 바로 아래에 있는 다른 파일(예: 사람이 관리하는 `lessons/index.md` 같은 목차 노트)은 읽지도 고치지도 않습니다.
- 교훈 폴더가 vault 밖으로 해석되거나, `topics/`가 심볼릭 링크이거나, 노트 파일이 심볼릭 링크·hard link·일반 파일이 아닌 경우에는 기록을 거부하고 검색에서도 제외합니다.
- 쓰기는 임시 파일에 쓴 뒤 rename하며, 같은 파일에 대한 쓰기는 한 프로세스 안에서만 직렬화합니다. 여러 pi 프로세스가 같은 주제를 동시에 고치면 한쪽 변경이 사라질 수 있습니다.
- 확인과 쓰기 사이에 다른 프로세스가 디렉터리를 심볼릭 링크로 바꾸는 공격은 막지 않습니다. vault 디렉터리는 사용자가 신뢰하는 위치라고 가정합니다.
- 손으로 고친 노트에 닫히지 않은 코드 펜스나 frontmatter가 있거나 `# <topic>` 앞에 다른 글이 있으면, 내용을 잃지 않도록 그 노트에는 기록하지 않습니다.

## 설치와 개발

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

순수 로직은 `lessons.ts`에 있고, pi와 연결하는 코드는 `index.ts`에 있습니다.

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
