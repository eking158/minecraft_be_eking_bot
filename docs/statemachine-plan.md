# 작업 구조를 상태 기계(state machine)로 나누는 계획

mineflayer-statemachine 의 생각(행동 = 상태, 넘어가는 조건 = 전이, 상태 안에 또 상태 = 중첩)을 빌리되,
라이브러리 자체는 mineflayer 의 `Bot` 객체에 묶여 있어서 쓰지 않고 150줄 정도의 작은 코어를 직접 만든다.

## 1. 지금 구조 (2026-12-09, bot.js 7,865줄)

`start()` 안의 `tick()` 하나가 매 게임 틱마다 모든 걸 정한다 (bot.js `tick()`, 6971행 부근).

1. **반사 행동** – 리스폰 요청, 차원 이동 대기, 먹기, 잠, 보트 확인, 몹 확인
2. **몸을 쓰는 동작 하나 고르기** – `if/else` 사슬: `state.dig` > `state.escape.move` > `state.suicide` > `state.place` > `state.stepIn`,
   그다음 크리퍼 도망(`checkFlee`)이 목표를 덮어쓰고, 없으면 `gotoTarget` / `followTarget` 으로 걷기
3. **작업별 tick** – 정해진 간격으로 `huntTick`(5틱), `recoverTick`(10), `bedTick`(5), `chestTick`(5), `portalTick`(10), `roadTick`(5), `shieldTick`(4), `armorTick`(60)
4. `player_auth_input` 하나 보내기

작업의 "상태"는 `state.*` 필드 20여 개에 흩어져 있다.

| 필드 | bot.js 안 등장 횟수 |
|---|---|
| `gotoTarget` | 175 |
| `state.boat` | 74 |
| `followTarget` | 45 |
| `state.road` | 44 |
| `state.hunt` | 40 |
| `state.dig` / `state.place` | 33 / 29 |
| `state.eat` | 29 |
| `state.explore` | 27 |
| `state.suicide`, `chestTask`, `recover`, `route`, `escape`, `sleepTask` | 각 20 안팎 |

### 이 구조에서 생기는 문제

- **"다른 일 하는 중인가?"를 목록으로 직접 적는다.** 같은 뜻의 목록이 여러 군데에 따로 있다.
  - `busyOtherwise()` – 15개 필드 (사냥을 할지 정할 때)
  - `tick()` 의 `onJob` – 10개 필드 (멈춰 있을 때 사람 쳐다볼지)
  - 지옥 도로 멈춤 감지 – 9개 필드
  - `cancelTasks()` – 9개 작업을 하나씩 끔
  - `roadTick` 의 후퇴 – `state.hunt/dig/place/stepIn/gotoTarget` 을 직접 null 로

  새 작업을 넣을 때 이 목록 중 하나라도 빠뜨리면 버그가 된다. 실제로 도로 멈춤 감지 목록에는 상자 작업·지옥문 이동이
  빠져 있었다가 최근 커밋(4db4059)에서야 `!state.chestTask && !state.portalTrip` 가 추가됐다.
- **끼어들기·이어가기가 작업마다 제각각이다.** 도로 → 보급(상자) → 지옥문 이동 → 다시 도로가 콜백과 `R.why` 문자열로 이어져 있다.
  크리퍼 도망은 `target` 을 덮어쓰는 식, 구덩이 탈출은 `escapeThenResume()`, 탐험은 `resumeExplore(prev)` 로 각자 처리한다.
- **지금 뭘 하는지 한눈에 안 보인다.** 그래서 `!road debug` 가 필드 15개를 한 줄로 찍는다.
- **파일 하나가 너무 크다.** 작업마다 따로 시험하거나 고치기 어렵다.

## 2. 새 구조

세 층으로 나눈다.

```
Brain (우선순위로 지금 할 일을 고름, 끼어들기/이어가기 담당)
 ├─ 생존 반사   : Respawn, DimensionChange, Flee(크리퍼), Surface(숨), Eat
 ├─ 시킨 일     : Road ─┬─ Travel / Dig / Place / Retreat
 │                      └─ Supply ─ ChestJob ─ (PortalTrip)
 │                ChestJob, PortalTrip, Recover(죽은 자리 아이템), Goto, Follow, Route, Explore, Sleep, Escape, Suicide
 └─ 배경 일     : Hunt/Combat, Armor, Stay, Idle(쳐다보기·anti-AFK)
        │
        ▼ 매 틱 "몸" 하나를 요청
Body (한 틱에 몸을 쓰는 동작 하나 + 겹칠 수 있는 동작)
   주 동작 : Walk(nav) | Dig | Place | StepIn | Ride/Boat | Still
   겹침    : Shield(웅크리기), UseItem(먹기·활), Look
        │
        ▼
 player_auth_input 1개
```

### 2-1. Job (작업) 인터페이스

```js
class Job {
  name = 'chest'           // 로그·웹에 보이는 이름
  priority = 50            // 생존 90+, 시킨 일 50, 배경 10
  interruptible = true     // 더 급한 일이 오면 잠시 멈출 수 있나
  everyTicks = 5           // 지금 chestTick 이 5틱마다 도는 것 그대로
  wants (ctx) {}           // 지금 하고 싶은가 (배경·반사 작업용: 배고프다, 크리퍼가 있다…)
  enter (ctx) {}           // 시작 / 이어서 시작
  tick (ctx) {}            // 'running' | 'done' | 'failed'
  pause (reason) {}        // 더 급한 일에 자리를 내줌 (걷던 길·연 상자 정리)
  resume () {}             // 다시 이어감
  exit (result) {}         // 끝 (성공/실패/취소)
  status () {}             // "상자 열기 (2번째 시도, 4초째)"
}
```

- 작업 안의 단계(`T.phase = 'walk' | 'opening' | …`, 도로의 `R.why`)는 그 작업의 **하위 상태 기계**로 옮긴다.
  단계 사이 전이를 한곳에 모아 적어서, 어떤 조건에서 어디로 넘어가는지 코드에서 바로 보이게 한다.
- 작업이 다른 작업을 부를 수 있다 (도로 → 보급 상자 → 지옥문). Brain 이 **스택**으로 들고 있다가
  아래 작업이 끝나면 위 작업의 `resume()` 을 부른다. 지금의 콜백 연결을 대신한다.

### 2-2. Brain

- 매 틱: 원하는 작업(`wants`)과 시킨 작업 중 우선순위가 가장 높은 것을 고른다.
  지금 작업보다 높고, 지금 작업이 `interruptible` 이면 지금 작업을 `pause` 하고 바꾼다. 급한 일이 끝나면 `resume`.
- `busyOtherwise()`, `onJob`, 도로 멈춤 감지의 필드 목록, `cancelTasks()` 는 전부 Brain 질문 하나로 바뀐다.
  - "다른 일 하는 중?" → `brain.current().priority > this.priority`
  - "모두 멈춰" (`!stop`) → `brain.cancelAll()`
  - "지금 뭐 해?" → `brain.describe()` → `지옥 도로 > 보급 > 상자 열기 (12초)`
- 작업마다 "멈춰 있음" 감지를 따로 두지 않고, Brain 이 공통으로 "이 작업이 N초째 같은 하위 상태에서 진전이 없다"를 본다.

### 2-3. Body

- 지금 `tick()` 의 `if/else` 사슬과 `target` 덮어쓰기를, 작업이 "이번 틱 몸 요청"을 내고 Body 가 하나를 고르는 방식으로 바꾼다.
- 겹칠 수 있는 동작(방패, 먹기, 활, 시선)은 지금처럼 같은 입력 패킷에 같이 싣는다.
- 걷기·수영·사다리·문·달리기 계산(지금 7080~7214행)은 Walk 동작으로 그대로 옮긴다. 이 부분은 실서버에서 맞춘 값이 많아 **내용은 바꾸지 않는다**.

## 3. 옮기는 순서 (한 번에 다 바꾸지 않는다)

각 단계는 따로 커밋하고, 매 단계 `npm test` 통과 + bot_test 월드에서 실서버 확인(`bot-live-test` 스킬)을 한 뒤 다음으로 넘어간다.

| 단계 | 할 일 | 크기 | 동작 변화 |
|---|---|---|---|
| 0 | **안전망 테스트**: 작업끼리 얽히는 경우를 mock 테스트로 고정. 도로 중 보급 상자·지옥문, 상자 작업 중 사냥 안 함, 크리퍼 도망 후 원래 일 이어가기, `!stop` 이 전부 끄기 | 테스트 4~6개 | 없음 |
| 1 | `brain.js` 코어(Job, Brain, 하위 상태 기계, 150줄 정도) + 단위 테스트 | 새 파일 | 없음 |
| 2 | 기존 작업을 **어댑터로 감싸기**: `ChestJob.tick = chestTick`, `wants = () => !!state.chestTask` 같은 식. `busyOtherwise`·`onJob`·`cancelTasks`·도로 멈춤 감지 목록을 Brain 질문으로 바꾸기 | bot.js 수십 줄 | 거의 없음 (목록이 한곳으로) |
| 3 | `!status`·웹 페이지·디스코드에 `brain.describe()` 표시, `!road debug` 대체 | 작음 | 보기만 바뀜 |
| 4 | Body 분리: `tick()` 의 동작 선택 사슬을 Body 로 | 중간 (tick 270줄) | 없음이 목표 |
| 5 | 작업을 하나씩 진짜 Job 으로 바꾸고 `tasks/*.js` 로 옮기기. 작은 것부터 | 작업당 한 커밋 | 작업별 |
| 6 | 콜백 연결(도로 → 보급 → 지옥문, `escapeThenResume`, `resumeExplore`)을 Brain 스택으로 | 중간 | 이어가기 방식 통일 |

**0단계 결과 (2026-12-09)**: `test/interplay-test.js` 추가, `npm test` 에 등록.
- 고정한 것: 걷다가 배고파지면 멈춰서 먹고 이어서 도착 / `!stop` 이 걷기·경로를 끔 / 상자 작업 중에는 사냥 안 함,
  상자 앞에서는 상자를 봄(옆 사람 쳐다보기 안 함), 끝난 뒤엔 사냥함 / 상자 창이 열린 채 `!stop` → 작업 삭제 + 창 닫기
- 이미 다른 테스트에 있는 것: 크리퍼 피했다가 목표로 이어가기, 탐험 `!stop`·죽은 뒤 이어서 탐험 (`nav-test`)
- **아직 없는 것: 지옥 도로가 보급(상자)·지옥문과 얽히는 경우.** 도로 시험 환경(지옥 지형, 캐기·놓기 응답)이
  없어서 빠졌다. 8번(도로)을 옮기기 전에 `road-test.js` 를 먼저 만든다.
- 참고: 플레이어가 16블록 안에 있으면 그 근처 동물은 "그 사람 것일 수 있어서" 사냥하지 않는다 (테스트 만들다 확인).

**1단계 결과 (2026-12-09)**: `brain.js` (Job, Brain, Phases) + `test/brain-test.js` (31개 확인, 게임 없이 0.02초).
bot.js 는 아직 쓰지 않는다. 정한 규칙:
- 시킨 작업은 `brain.start(job)` – 새 지시는 이전 지시를 취소한다. 작업이 부른 작업은 `job.startChild(child)` – 부른 작업 위에 쌓이고,
  끝나면 부른 작업이 `resume(ctx, { job, result, why })` 로 결과를 듣는다. 부른 작업은 그동안 `pause` 를 받는다.
- 스스로 시작하는 작업(먹기·사냥·도망)은 `brain.register(job)` + `wants(ctx)`. **실제로 뽑혔을 때만** 실행 중으로 친다.
- 우선순위가 높은 작업이 끼어들면 지금 작업은 `pause`, 끝나면 `resume`. `interruptible: false` 인 작업은 긴급(`URGENT` = 100 이상,
  리스폰·차원 이동)에만 양보한다.
- 작업 하나를 취소하면 그 위에 쌓인 작업이 먼저 취소된다. `cancelAll` 도 위에서부터.
- `tick()` 이 예외를 던지면 그 작업은 `failed` 로 끝나고 로그에 남는다. Brain 은 계속 돈다.
- `everyTicks`/`offset` 으로 지금의 틱 간격(상자 5틱 등)을 그대로 쓴다. 고르는 건 매 틱, 실행은 그 간격마다.
- Phases: 단계가 다음 단계를 고르든 transition 으로 넘어가든, **새 단계는 다음 틱부터** 실행된다.

**2단계 결과 (2026-12-09)**: bot.js 안에 **작업 표** 하나(`brain.track(new Tracked(...))`, `busyOtherwise` 자리).
작업마다 한 줄: 켜져 있는지(`active`), 멈추는 방법(`cancel`), 어떤 질문에 해당하는지(꼬리표).
- 표로 바꾼 6곳: `busyOtherwise`(꼬리표 holdsHunt), 방패(holdsShield), 도로 멈춤 감지(roadStallOk), 도로가 기다리는 것(roadWaits),
  쳐다보기 `onJob`(work), `cancelTasks`(표의 `cancel`, 예전 순서 그대로). `brain.js` 에 `Tracked` 와 `track / any / activeTracked` 추가.
- 꼬리표는 예전 목록을 **그대로** 옮겼다 (동작 변화 없음). 새 작업은 표에 한 줄만 넣으면 된다.
- 그대로 둔 곳: "움직이는 중" 판단 2곳(`onTheMove`, `checkFlee` 의 `idle`) → 4단계(Body), "지금 하는 일" 문구 2곳(`!status`, 사망 보고) → 3단계.
- 실서버 확인 (bot_test, bot_1·bot_2, 2026-12-10 0:12~0:15): 두 봇 모두 `!route`/`!explore` → `!stop` 으로 꺼짐,
  상자 정리 중엔 소를 안 건드리고 끝난 2초 뒤 사냥 시작, 상자 창이 열린 순간 `!stop` → "상자 정리 중지" 후 다시 열기 정상.
  표 관련 오류 0건. (밤이라 bot_1 은 사냥 중 좀비에게, bot_2 는 엔더맨에게 죽음 – 표와 무관)
- 표로 옮기며 보인 예전 목록의 차이 (지금은 그대로, 나중에 정할 것):
  - 지옥문 이동 중엔 사냥·방패를 막지 않는다 (상자 정리·아이템 찾기는 막는다)
  - 지옥 도로 중엔 사냥을 막지 않는다 (도로가 가까운 몹을 먼저 잡게 한 것 – 의도)
  - 몹을 쫓아 걷는 `gotoTarget.hunt` 도 "일하는 중"(work)으로 쳐서 쳐다보기를 안 한다
  - 자리 지키기(`!stay`)는 사냥을 막는다 (지옥 도로 중이 아니면)

**3단계 결과 (2026-12-10)**: "지금 하는 일"이 한 줄로 통일됐다 (`brain.describe()`).
- 작업 표의 줄마다 `text`(문구), `show`(reflex / job / action / hidden), `order`(사슬 순서), `alone`(다른 일이 없을 때만) 추가.
  예전 웹 페이지의 자세한 문구(조약돌 개수, 상자 단계, 탐험 청크 수, 경로 몇 번째…)를 각 줄로 옮겼다.
- Brain 이 매 틱 `observe()` 로 작업마다 시작 시각을 기억 → 사슬 마지막 작업에 걸린 시간 표시.
  예: `위험한 몹을 피하는 중! · 경로 이동 중 1/3: (-215, 65, 3) > (-215, 3) 로 이동 중 (10초)`
- 쓰는 곳: `!status`(디스코드에서도), 사망 보고(디스코드), 웹 페이지 "봇" 칸, 지도 정보 줄. 예전 문구 3곳(`!status`, 사망 보고,
  웹의 긴 조건문)은 지움. 보트로 물 건너기는 표시만 하는 줄(꼬리표 없음)로 추가.
- `!road debug` 는 도로 안쪽 값(대기 이유, 멈춘 시간 등)까지 보여줘서 그대로 둠.
- 실서버(bot_test, bot_1·bot_2) 확인: 대기/자리 지키기, 경로 이동, 탐험 중 문구가 `!status`·웹에 같게 나옴.

**4단계 결과 (2026-12-10)**: `tick()` 안을 표 세 개로 정리 (동작 변화 없음).
- `BODY`: 한 틱에 몸을 쓰는 동작 (블록 캐기 > 구덩이 탈출 > 스스로 죽기 > 블록 놓기 > 들어가기). 처음 원하는 줄 하나만 몸을 쓰고
  그 틱엔 걷지 않는다. 지금 누가 몸을 쓰는지 `state.bodyOwner`.
- `WHILE_ALIVE`: 살아 있을 때 움직이기 전 확인 (몹·자리 지키기 20틱, 문 닫기 10틱, 바이옴·탐험 20틱, 먹기·잠·보트 매 틱)
- `TASK_TICKS`: 작업들의 tick 과 간격 (사냥 5, 아이템 찾기 10, 침대 5, 상자 5, 지옥문 10, 도로 5, 발자취 4, 방패 4, 공기 20, 갑옷 60)
- 걷기·수영·사다리·문 계산은 그대로 (실서버에서 맞춘 값이 많아서). 진짜 "작업이 몸을 요청" 하는 구조는 5단계에서 작업을 Job 으로 바꿀 때.
- 실서버(bot_test, bot_1): 나뭇잎으로 가둔 뒤 `!goto` → 나뭇잎 두 칸을 부수고(블록 캐기 = BODY) 걸어 나가 도착.
  구덩이 탈출은 확인 못 함: 세 봇 모두 bot_test 에 멈춘 지옥 도로 작업(`data.road`, 33/200)이 남아 있어 그 월드에선 탈출을 안 한다.

**5단계 – 1번 상자 결과 (2026-12-10)**: 상자 정리가 Brain 이 직접 돌리는 첫 Job (`ChestJob`).
- 단계는 `Phases`: walk → opening → loading → moving. 서버가 창을 열면(`container_open`) opening → loading 으로 넘어감.
  `finishChest()` 가 끝을 정하고(`T.result`), `!stop`/새 지시는 Job 의 `exit('cancelled')` 가 창을 닫는다.
- Brain 은 `TASK_TICKS` 에서 매 틱 `brain.tick()`, 상자 Job 은 `everyTicks: 5, offset: 1` (예전 chestTick 그대로).
- `state.chestTask` 는 Job 의 데이터로 남김 → 작업 표 꼬리표(사냥·방패·도로)와 웹은 그대로. 표의 상자 줄은 표시만 숨김.
- 시작하는 곳 두 군데(`!chest go`, 지옥 도로 보급) 모두 `startChestJob()`.
- "지금 하는 일"은 Brain 의 Job 도 같은 사슬에 넣는다 (`Job.show/order/text`).
- **파일 분리(tasks/chest.js)는 보류**: 상자 Job 이 `gotoTarget`(bot.js 안의 변수)을 직접 바꾼다. 이동을 함수 뒤로 숨긴 뒤에 옮긴다.
- 실서버(bot_test): bot_1 정리 끝까지(단계 로그 확인), bot_2 옮기는 중 `!stop` → "작업 취소: 상자 정리" + 창 닫힘, 다시 열기 정상.
  (bot_2 가 한 번 끊긴 건 Xbox 신호 서버 종료 – 무관)

**5단계 – 2번 지옥문 결과 (2026-12-10)**: `PortalJob` (walk → in → out).
- 이벤트로 넘어감: 지옥문 앞 도착(goto onDone) → in, 차원 이동 도착(onDimensionArrived) → out, 밖으로 나옴 → 끝.
  in 에서 12초 안 넘어가면 다시 walk (3번까지) – 예전 portalTick 을 단계 안으로. 간격 10틱/6 그대로.
- `brain.end(job)`: 이벤트·콜백으로 끝난 작업을 바로 끝냄 → done() 콜백이 다음 작업(도로 보급의 상자)을 시작해도 "취소"로 안 남음.
  상자 Job 의 `finishChest` 도 같이 씀. Brain 은 이미 끝난 작업을 두 번 끝내지 않는다.
- `test/portal-test.js` 새로 (가짜 서버: 지옥문 1초 서 있으면 change_dimension, 지옥 쪽 지옥문에서 걸어 나오기, !stop).
- 실서버(bot_test, bot_1·bot_2): 지상→지옥→지상 둘 다 성공. 12/05 의 지상 지옥문(94~97, -105)이 없어져 있어서
  bot_main 으로 같은 자리에 다시 만듦 (흑요석 틀 62~66, 지옥문 `portal ["portal_axis"="x"]` 63~65 – 바닥 높이와 맞아야 봇이 들어감).

**5단계 – 3번 아이템 찾기 결과 (2026-12-10)**: `RecoverJob` (portal → walk → pick). **처음으로 "작업이 부른 작업"을 실제로 씀.**
- 다른 차원에서 죽었으면 portal 단계가 `startPortalTrip(dim, done, { parent: this })` 로 지옥문 이동을 자기 위에 쌓는다.
  지옥문 이동이 끝나면(brain.end) 아이템 찾기가 `resume` 되고 walk 로. Brain 로그: `작업 시작: 아이템 찾으러 가기 > 지옥문 이동`.
- 쌓일 때 부른 쪽이 아직 한 번도 안 돌았으면 시작 시각을 그때로 (걸린 시간 표시용).
- `finishRecover` 는 `brain.end` 를 먼저: 끝나고 부르는 then()(탐험 이어가기 등)이 새 지시를 시작해도 안전.
- 동작 변화: 죽은 뒤 남아 있던 상자 Job 은 아이템 찾기가 시작될 때 취소된다 (예전엔 둘이 동시에 다른 곳으로 가려 했음).
- `test/portal-test.js` 에 "지옥에서 죽음 → 지상 리스폰 → 지옥문 → 줍기" 추가. (테스트 함정: `state.recover` 에 then() 이 있어
  `waitFor` 조건으로 그대로 돌려주면 await 가 Promise 로 여겨 영원히 기다린다 → `!!` 로)
- 실서버(bot_test): bot_1 지상에서 죽고 25블록 돌아가 검 되찾기(9초), bot_2 지옥에서 죽고 지상 리스폰 → 지옥문 → 되찾기(12초).
  (bot_2 리스폰 지점은 시험 동안만 지옥문 옆으로, 끝나고 `/clearspawnpoint`)

**5단계 – 4~9번 결과 (2026-12-11)**: 남은 작업 모두 Brain 이 돌린다. 데이터(`state.xxx`)는 그대로 두고 Job 이 감싼다
(웹·`!status`·작업 표 꼬리표는 그대로, 표의 해당 줄은 표시만 숨김).
- **잠·침대** `SleepJob` (`잠자기`): 침대 놓기(bedTick, 5틱/2)와 침대로 가서 눕기(checkSleep, 매 틱)가 한 Job 안에서 서로 넘겨줌
  (몬스터 때문에 침대 옮기기도 같은 Job). 잠들면 끝, 포기하면 마지막 답을 이유로 실패. 침대로 걷기는 `task: true` 로 바꿈
  (예전엔 걷기 시작이 다른 작업을 취소했음 – 이제 `!sleep` 이 시작할 때 `cancelTasks()` 를 한 번 부름).
- **탐험·경로** `ExploreJob`(20틱/10, 예전 exploreTick) / `RouteJob`: 다리 하나하나는 걷기의 onDone 이 다음을 부름 (그대로).
  죽은 뒤 이어서 탐험은 새 ExploreJob (`resumeExplore`). 체력 낮아 멈춤 = 실패, 되돌아갈 길도 없어 멈춤 = 끝.
- **구덩이 탈출** `EscapeJob`: 걷던 작업(스택 맨 위) **위에 쌓인다** → 나오면 그 작업이 이어서 같은 길을 걷는다. 단계는 여전히
  캐기/놓기 콜백(escapeStep)과 BODY 표. **스스로 죽기** `SuicideJob`: 죽으면 끝(onDeath), 못 죽으면 실패.
- **사냥·방패**: Brain 에 **같이 도는 작업**(`brain.alongside(job, { after })`)을 새로 만듦 – 다른 일을 하는 중에도 자기 간격으로
  돌고 끝나지 않음. `on()` 이 참일 때만 "지금 하는 일"에 나오고 `any(꼬리표)` 에 셈. 사냥(5틱/3)은 주 작업 앞, 방패(4틱/0)는 뒤.
  `!stop` 은 이들을 끄지 않는다 (예전과 같음). 막는 규칙(holdsHunt·holdsShield)은 그대로 — **예전 목록끼리 달랐던 4가지는 손대지 않음**.
- **지옥 도로** `RoadJob`: 같이 도는 작업(5틱/4, 주 작업 뒤). 이 월드 도로가 켜져 있으면 스스로 돈다. 보급 상자·지옥문·아이템 찾기를
  부르는데, 그동안에도 도로 tick(용암 막기, 멈춤 감지)이 계속 돌아야 해서 스택에 올리지 않았다. `!stop`/새 지시 → `cancel()` → 멈춤.
  먼저 `test/road-test.js` 를 만듦: 가짜 지옥에서 3블록 도로 (굴 파기 → 벽, 옆 용암 막기, 중간에 `!stop` → 멈춤 유지 →
  `!road` 로 이어서, 조약돌 모자라 보급 상자(상자 Job) → 완성 보고, 각 칸 조약돌 고리 확인).
- **보트·탈것** `BoardJob`(`탈것 타기`: 보트 놓기 → 타기, 매 틱 checkBoat) / `BoatTripJob`(`보트로 물 건너기`: 걷던 작업 위에 쌓여
  건너고 보트 줍고 끝나면 그 걷기를 이어감). 타고 있는 것 자체는 몸의 상태 (표의 '타고 있음' 줄, 표시만).
  동작 변화: 건너는 중이나 타러 가는 중에 새 지시가 오면 취소된다 (예전엔 건넌 뒤 예전 목적지로 되돌아가 새 지시를 덮어썼음).
- `TASK_TICKS` 에 남은 것: 공기·갑옷·`brain.tick`·발자취. `WHILE_ALIVE`: 몹·자리 지키기·문·바이옴·먹기.
- 각 테스트에 Brain 로그 확인 추가 (sleep, nav, escape, suicide, boat, ride, road, brain).
- **주의**: 무언가에 타 있는 동안 `tick()` 은 조종하고 바로 돌아가서 Brain 이 돌지 않는다 (사냥·도로도 예전처럼 안 돎).
  그래서 탄 순간 `BoardJob` 은 `onEntityLink` 에서 끝내고, 물 건너기 확인(`checkBoatTrip`)은 타 있는 동안 그 자리에서 부른다
  (실서버에서 "보트에 타 있어요 > 보트에 타러 가는 중"이 남는 것을 보고 고침, boat-test 에 확인 추가).
- 실서버(bot_test, bot_1·bot_2, 2026-12-11): 경로 이동 끝까지·물속 목표는 실패 이유와 함께 끝, 탐험 `!stop` → 취소,
  `!sleep` 해변(평평한 2칸 없음) → 3번 걸어보고 실패 / 돌판 위 → 둘 다 침대 놓고 잠듦 (bot_2 는 처음엔 bot_1 침대로 가서
  "다른 사람이 쓰는 중"으로 실패 – 예전과 같음), `!boat ride`·내리기·다시 타기·`!boat take`, 소 사냥(bot_2 2번 때려 잡음),
  bot_1 은 소에게 가다 물을 만나 **자동으로 보트를 꺼내 건너고 주움**(`작업 끝: 보트로 물 건너기`). 오류 로그 0건.
  시험용 돌판·침대·리스폰 지점·검·보트·소고기는 지움 (소환한 소 중 bot_1 쪽 1마리는 남았을 수 있음).
- 실서버 추가 확인(Eking The God 의 "bot-test", 2026-12-11 밤; 월드 이름이 bot_test → bot-test 로 바뀌어 예전 멈춘 도로는
  이 월드 것이 아니게 됨 – bot_1 의 예전 도로는 `bots/bot_1/road-backup-bot_test.json` 에 보관):
  - 스스로 죽기(bot_1): 바다에서 `!suicide yes` → 물에 빠지기로 22초 만에 죽음, `작업 끝: 스스로 죽기`, 리스폰 2초.
  - 구덩이 탈출(bot_2): 4칸 흙 구덩이에서 `!goto` → `작업 시작: 구덩이 탈출` → 벽 흙 3개 캐서 쌓고 9초 만에 나옴 →
    `작업 끝` → "하던 이동을 계속해요"(같은 걷기 이어감).
  - 지옥 도로(bot_1): 지옥에 netherrack 상자 + 방 + 옆 용암을 cheat 로 만들고 `!road 0 64 0 4 0`(5블록). 검이 없어 보급
    기다림 → 검 받고 `!stop`(`지옥 도로 작업 멈춤`) → `!road` 이어서 → 용암 막음(서버에서 조약돌 확인) → 굴 끝 → 벽 → 완성.
    전 칸 검사에서 **마지막 칸 바닥 모서리 (4,63,3) 1칸이 공기**였음 (리팩터링 전부터 있던 문제).
  - 원인(실서버로 확인): 서버는 우리가 마지막으로 캔 칸을 계속 "캐는 중"으로 둔다 (`stop_break` 를 보내도). 굴의 마지막
    칸(마지막 단면의 바닥 모서리)에 놓은 조약돌이 맨손으로 캐는 시간인 ~10초마다 다시 부서짐 – cheat `/setblock` 으로
    놓아도 5초 만에 부서지고, 봇을 다시 접속시키면 그대로 남음. 12-05 의 "조약돌이 사라졌어요" 수백 번도 이것으로 보임.
  - 고침: 캐기가 끝나거나(성공·실패·취소) 다른 칸을 캐기 시작하면 다음 입력에 그 칸의 `abort_break` 를 보냄.
    또 완성 확인은 마지막 조약돌을 놓고 15초 동안 마지막 단면들이 그대로일 때만 (예전 4초).
    road-test 의 가짜 서버가 abort 전까지 그 칸을 계속 캐도록 바꿈 (고치기 전 코드로는 실서버와 똑같이 7번 되돌려져 멈춤),
    dig-test 에 abort_break 확인. 실서버: `!road 8 64 0 10 0` → "사라졌어요" 0번, 마지막 놓기 15초 뒤 완성, 모서리들 서버에서 조약돌.
  - 오류 로그 0건.

**6단계 결과 (2026-12-11)**: 작업이 끝난 뒤 이어가는 방식을 두 가지로 통일.
- **작업이 부른 작업** → 부른 작업 위에 쌓고(`parent`), 끝나면 부른 작업이 `resume(ctx, { job, result, why })` 로 듣는다.
- **스택 밖에서 시작한 작업**(명령어의 답, 같이 도는 지옥 도로) → `brain.start(job, { onEnd })`. Brain 이 어떻게 끝나든
  (끝·실패·취소) `exit` 뒤에 한 번 부른다. 명령어 쪽은 `doneOnEnd(done)` 로 감싸서 취소일 땐 말하지 않는다 (예전과 같음).
- Brain: `start(job, { parent, onEnd })`, `cancelAll(why, { keep })` (그 작업과 아래는 남김). brain-test 에 확인 추가.
- 바꾼 사슬:
  - **다른 차원으로 가기** `TravelJob` (새로): 48블록 안에 지옥문이 없으면 써 본 지옥문으로 걸어감 → 지옥문 이동을 위에 쌓음
    → `resume` 으로 끝. `travelDim(dim, done, { parent })` 가 만든다. `!portal`·지옥 도로·아이템 찾기·보급이 모두 이것을 씀.
    지옥문 이동(`startPortalTrip`)은 `t.done` 대신 Brain 으로 결과를 알림.
  - **보급** `SupplyJob` (새로): 상자마다 travel(다른 차원이면 TravelJob 위에) → walk → chest(상자 Job 위에) → pause → 다음.
    예전엔 `roadChest`·`next()`·`setTimeout` 콜백 사슬. 도로(같이 도는 작업)는 보급 중 기다리다가, 보급이 어떻게 끝나든
    풀린다 (예전엔 상자 Job 이 다른 일로 취소되면 30분 감시가 풀 때까지 멈춰 있었음).
  - **아이템 찾기**: `startRecover(then)` → `startRecover({ parent })`. 다른 차원이면 TravelJob 을 위에 쌓고 `resume`.
  - **죽은 뒤 탐험**: 탐험 Job 이 죽어 있는 동안에도 스택에 남는다(`e.dead`, 나머지는 `cancelAll(keep)` 로 멈춤). 리스폰 후
    아이템 찾기가 그 위에 쌓이고, 끝나면 탐험이 `resume` 에서 이어간다(`carryOn`). `exploreAfterRespawn`·`resumeExplore` 지움.
  - **구덩이 탈출**: 막힌 걷기를 Job 이 들고 있다가 `exit` 에서 이어 걷거나(끝) 그 걷기에 'trapped' 를 알림(실패). done 콜백 지움.
- 같이 고친 것: 보급을 기다리는 중에 필요한 걸 받으면 "가 필요한데…"(빈 목록)로 다시 기다리던 것 → 바로 작업으로 돌아감.
- 테스트: brain-test(onEnd, cancelAll keep), road-test(보급 Job 위에 상자 Job), recover-test(탐험 중 죽음 → 탐험 위에서 아이템
  찾기 → 같은 탐험 Job 이 이어감, 새 경우), nav-test·portal-test 기대값을 새 사슬로.
- 실서버(bot-test, bot_1·bot_2):
  - bot_2 탐험 중 검을 들고 죽음 → `작업 시작: 탐험 > 아이템 찾으러 가기` → 되찾음 → `작업 이어서: 탐험 (아이템 찾으러 가기 done)`.
  - bot_2 구덩이 → `!goto` → 탈출 → "하던 이동을 계속해요".
  - bot_1 지옥에서 조약돌 10개로 `!road 11 64 0 13 0` → `작업 시작: 보급` → `보급 > 상자 정리` → `작업 이어서: 보급 (상자 정리 done)` →
    `작업 끝: 보급` → 도로 완성.
  - bot_1 `!portal`(지옥 방에 cheat 로 만든 지옥문) → `다른 차원으로 가기 > 지옥문 이동` → 오버월드 도착.
- 남은 것: 지옥 도로 자체가 하는 걷기(`digWalkTo`)·도로가 스스로 시작하는 지옥 가기/돌아오기는 도로가 같이 도는 작업이라 `onEnd`
  (`travelDim` 의 done) 를 쓴다.

**파일 나누기 결과 (2026-12-12)**: `bot.js` 8,411줄 → 약 4,100줄, 작업 13개를 `tasks/*.js` 로 (동작 변화 없음).
- 방법: `start()` 안의 코드는 서로 수백 개의 이름을 함께 써서 손으로 옮기면 빠뜨리기 쉽다. 그래서 `tools/split-task.js` 가
  TypeScript 파서(이미 node_modules 에 있음)로 옮길 코드가 쓰는 이름 중 `start()` 나 파일 위쪽에 있는 것을 모두 찾아
  `bot.<이름>` 으로 바꾸고, `start()` 맨 위의 **kit**(`const bot = { get state () { return state }, … }`, `let` 은 setter 도)에
  넣는다. 옮긴 코드가 선언한 것 중 `bot.js` 가 쓰는 것은 `const { … } = require('./tasks/<이름>')(bot)` 로 돌려받는다.
  `gotoTarget`·`followTarget` 같은 `let` 도 kit 의 setter 로 그대로 바꿀 수 있어서, 미리 함수 뒤로 숨길 필요가 없었다.
- `tools/check-names.js`: TypeScript 의 "Cannot find name" 만 골라 모든 파일에 없는 이름이 없는지 확인 (옮길 때마다 실행).
- 옮긴 것 (줄 수): road 980(도로·발자취·직접 파서 가기·보급·작업 루프), boat 822(보트·탈것 조종·자동 보트), combat 417(활·방패·
  사냥 Job), escape 396, sleep 322(잠·침대), explore 266(경로·탐험), portal 258(지옥문·다른 차원으로 가기), chest 252, eat 209,
  suicide 209, armor 149, recover 148, items 115(버리기).
- `bot.js` 에 남긴 것: 접속·패킷 처리, 죽음·리스폰, 몹·플레이어, 이동·길찾기·문·도구·블록 캐기/놓기 같은 여러 작업이 함께 쓰는 것,
  작업 표, 명령어(약 700줄), BODY·tick, 웹/디스코드/관리자.
- 함정 1개: 활 코드에 지역 변수 `B`(활 상태)가 있어서 처음엔 kit 이름 `B` 가 가려졌다 (combat-test 가 잡음). kit 이름을 `bot` 으로
  바꾸고, 도구는 옮길 코드에 `bot` 이라는 이름이 있으면 거절한다.
- 자리가 어색한 것 (나중에 옮길 것): `aimAt`·`hitEntity`·`fireballTick` 이 boat.js, `clickBlock` 이 sleep.js, `sendStackRequest`
  가 items.js, `toolLeft`·`portalsHere`·`notePortal` 이 road.js, `DIRS4`·`NATURAL` 이 escape.js 에 있다 (원래 그 구역에 있던 것).
- 테스트: 23개 파일 모두 통과, 로그에 ReferenceError/TypeError 0건.
- 실서버(bot-test, 2026-12-12 0:32~0:47, bot_1·bot_2 를 새 코드로 다시 켬) – 파일마다 한 번씩:
  suicide(bot_2 바다에서 `!suicide yes` → 물에 빠져 죽음, 작업 끝), boat(bot_1 `!boat ride`·leave·take), explore+recover(bot_2
  탐험 중 죽음 → `탐험 > 아이템 찾으러 가기` → `작업 이어서: 탐험`, 바다에서 죽은 두 번은 검이 물에 떠내려가 못 찾음 – 돌판 위에선
  되찾음), combat(bot_2 드라운드 잡음), items(썩은 살점 자동 버림), armor(철 갑옷 4개 바로 입음), eat(배고픔 6 → 빵 먹기),
  escape(bot_1 흙 구덩이 → 나와서 `!goto` 이어서 도착), sleep(bot_1 가진 침대 놓고 잠듦), chest+road(지옥에서 조약돌 10개로
  `!road 14 64 0 15 0` → 보급 > 상자 정리 → 완성), portal(`!portal` → `다른 차원으로 가기 > 지옥문 이동` → 지상).
  코드 오류 로그 0건 (월드가 친구 목록에서 잠시 안 보일 때의 재접속 메시지만).
- 실서버 중 한 번: 다시 켠 뒤 월드가 Xbox 친구 월드 목록에서 사라져 봇들이 못 들어감 (bot_main 은 예전 연결로 남아 있었음).
  호스트가 월드를 다시 여니 바로 들어감.

**파일 나누기 2차 + 도로 콜백 (2026-12-12)**: `bot.js` 약 4,100줄 → 2,749줄.
- **지옥 도로의 남은 콜백**: Brain 에서 같이 도는 작업도 부모가 될 수 있다 (`start(job, { parent: 같이 도는 작업 })`: 이전 지시는
  취소되고, 끝나면 그 작업이 다음 tick 전에 `resume` 으로 듣는다. `canParent(job)`). 도로가 시작하는 일 셋 — 지옥으로 가기,
  도구가 닳아 지상으로 돌아가기, 보급을 기다리며 상자 쪽 차원으로 가기 — 과 보급 Job 이 모두 도로의 자식이고
  `RoadJob.resume` 이 결과를 받는다 (`roadTrip` / `roadTripDone`). 보급이 중간에 멈췄을 때 도로를 푸는 것도 resume 으로.
  로그: `작업 시작: 지옥 도로 > 보급 > 상자 정리`, `작업 이어서: 지옥 도로 (보급 done)`.
  (도로가 직접 하는 걷기 `digWalkTo`·`walkOnto`·`startGoto` 의 onDone 은 걷기 자체라 그대로.)
- **큰 덩어리**: `core/commands.js`(명령어 722줄), `core/movement.js`(길찾기·위험한 몹·갇힘·바이옴·문·이동 도우미),
  `core/blocks.js`(블록 캐기·놓기·보이는 것·도구). 작업이 아니라 봇의 바탕이라 `core/` 에. `bot.js` 에는 접속·패킷·죽음/리스폰·
  작업 표·BODY/tick·웹/디스코드가 남음.
- **공통 함수 제자리로** (`tools/move-decl.js` 새로): `aimAt` → core/movement, `hitEntity`·`fireballTick` → combat,
  `clickBlock`·`toolLeft`·`DIRS4`·`NATURAL` → core/blocks, `portalsHere`·`notePortal` → portal, `sendStackRequest` → bot.js.
  move-decl 은 옮긴 뒤 파일마다 돌려주는 이름(`return { … }` 와 bot.js 의 require 줄)과 kit 을 다시 계산한다.
- `tools/check-names.js` 는 이제 kit 에 없는 `bot.<이름>` 도 잡는다 (TypeScript 는 속성 접근이라 못 봄).
- 테스트: brain-test(같이 도는 부모: 이전 지시 취소, 다음 tick 전에 resume, 취소도 알림), road-test(보급이 도로의 자식).
  전체 23개 파일 통과, ReferenceError/TypeError 0건.
- 실서버(bot-test, 2026-12-12 1:15~1:22, bot_1):
  - 지상에서 `!road` → `작업 시작: 지옥 도로 > 다른 차원으로 가기 > 지옥문 이동` → `작업 이어서: 지옥 도로 (다른 차원으로 가기 done)`
    → 지옥에서 도로 완성.
  - 지옥에서 조약돌 10개로 `!road` → `지옥 도로 > 보급 > 상자 정리` → `작업 이어서: 지옥 도로 (보급 done)` → 완성.
  - 명령어(core/commands)·걷기(core/movement)·캐기/놓기(core/blocks)는 위 과정에서 계속 쓰임. 코드 오류 로그 0건.
  - 처음엔 밤이라 지상 지옥문 앞에서 스켈레톤에게 죽음 (시험 환경 문제). 또 도로를 끝낸 뒤 좀비화 피글린을 쫓다가, cheat 로
    막아 둔 시험 공간 안이라 "갇혔다"고 보고 완성된 도로 안에 조약돌 4개를 쌓음 – 진짜 도로는 열린 지옥과 이어져 있어서
    생기지 않는 상황이고 예전부터 같은 동작 (지운 뒤 계속).

### 먼 지옥문까지 걸어가기 (2026-12-12)

- 실서버(bot_test, bot_1)에서 처음 확인: 지옥 (182, 14, -7)에서 `!portal overworld`. 48블록 안에 지옥문이 없어서 전에 지나간
  지옥문으로 걸어감. 고치기 전에는 시작할 때 가장 가까웠던 (20, 65, -13)만 보고 걸어서, 20블록 위라 닿지 못하고
  (5, 44, -11)에서 약 1분 반 동안 18칸짜리 일부 경로만 다시 찾음. 바로 옆(5블록)의 (11, 46, -14) 지옥문은 보지 않음.
- 고친 것 (`tasks/portal.js` TravelJob):
  - 걷는 동안 2초마다 들어갈 수 있는 지옥문이 48블록 안에 보이는지 보고, 보이면 그 지옥문으로 바로 들어감.
  - 전에 지나간 지옥문 자리까지 갔는데 들어갈 지옥문이 없으면(부서짐 등) 실패로 끝냄. 전에는 같은 자리로 끝없이 다시 걸었음.
- 테스트: portal-test 에 두 경우 추가 (가는 길에 지옥문이 보임 → 그쪽으로 넘어감 / 있던 자리에 지옥문이 없음 → 한 번 실패).
- 다시 실서버: 같은 자리에서 24초 만에 `가는 길에 들어갈 수 있는 지옥문이 보여서 그쪽으로 가요` → (11, 46, -14) → 지상
  (95, 64, -106), 모두 약 2분. 멈춤 없음.

### 아이템 찾으러 가다가 죽기 (2026-12-12)

- 실서버(bot_test, bot_2): 지옥에서 마그마 큐브 떼에게 죽음 → 다이아몬드 장비를 찾으러 맨몸으로 같은 곳에 다시 감 → 또 죽음.
  그 뒤 25분 동안 "죽은 자리로 아이템 찾으러 가는 중"인 채 리스폰 자리에 서 있음. 죽으면 걷기가 지워지는데 걷기의 onDone 은
  오지 않아서 RecoverJob 이 walk 단계에 영원히 남음 (그동안 사냥·방패도 막힘).
- 고친 것 (`tasks/recover.js`, `bot.js` onDeath):
  - 아이템 찾는 중에 죽으면 그 작업을 실패로 끝냄 (`recoverDied`).
  - 그때 가진 귀한 아이템은 다시 찾으러 가지 않음 (같은 곳에서 또 죽을 수 있어서) – 알림만.
  - 리스폰 직후 찾으러 나서기 전에 빈손으로 또 죽으면 앞서 죽은 자리 기록을 지우지 않음 (전에는 지워져서 아이템을 버림).
- 테스트: recover-test 에 세 경우 추가. 전체 23개 통과.
- 다시 실서버(bot_2, 치트로 장면만): 검을 들고 죽음 → 19블록 걸어가는 중 다시 죽음 → `작업 실패: 아이템 찾으러 가기 (아이템
  찾으러 가다가 죽었어요)` → 리스폰 뒤 대기 중 (다시 가지 않음).
- 남은 것: 일하는 중(holdsHunt)에는 사냥 코드가 아예 안 돌아서, 몹이 바로 붙어도 반격하지 않는다. 위 "예전 목록 차이 4가지"와 함께 정할 것.

5단계 순서 (괄호는 지금 bot.js 대략 줄 수):

1. **상자** `chestTask` (~240) – 단계가 이미 분명(walk → opening → …)해서 시범으로 좋음
2. 지옥문 이동 `portalTrip` (~150)
3. 죽은 자리 아이템 `recover` (~100)
4. 잠·침대 `sleepTask`/`bedTask` (~280)
5. 탐험·경로 `explore`/`route` (~220)
6. 구덩이 탈출 `escape`, 스스로 죽기 `suicide` (~370, ~200)
7. 사냥·전투·활·방패 `hunt` (~470) – 배경 작업, 우선순위 규칙이 많아 중간에
8. **지옥 도로** `road` (~900) – 가장 크고 얽힌 곳이라 마지막. 이때까지 만든 Brain 스택·공통 멈춤 감지를 그대로 쓴다
9. 보트·탈것 (~760) – Body 의 Ride 동작과 함께. 실서버 특이점이 많아 맨 마지막

## 4. 지켜야 할 것

- **실서버에서 맞춘 동작은 그대로 옮긴다.** 슬롯 이름, 오프핸드 1번 칸, 보트 조종, `dimension_change_ack`, 줍기 후 칸 정보 없음 등 (메모리 `bedrock-server-quirks`). 구조만 바꾸고 숫자·순서는 손대지 않는다.
- **틱 간격 유지**: 지금 `chestTick` 5틱, `portalTick` 10틱 같은 간격을 `everyTicks` 로 그대로 둔다. 간격이 바뀌면 서버 반응 타이밍이 달라진다.
- **한 단계에 한 가지만**: 구조 변경 커밋과 동작 수정 커밋을 섞지 않는다. 실서버에서 이상하면 바로 그 커밋만 되돌릴 수 있게.
- **저장 형식 유지**: `data.json` 의 `data.road`, 상자 목록 등은 그대로. 작업 중에 재시작해도 이어가야 한다.
- bot_1·bot_2 는 치트 없이 확인한다.

## 5. 기대 효과

- 새 작업(예: 자동 건축, 아이템 운반 경로)을 넣을 때 `Job` 하나만 만들면 됨. 다른 작업 목록을 고칠 일이 없음
- "지금 뭐 하는지"가 웹·디스코드에 항상 보임 → 멈춤 원인 찾기가 쉬워짐
- 끼어들기(먹기, 크리퍼, 체력 낮음)와 이어가기가 모든 작업에 같은 규칙으로 적용됨
- 작업별 파일과 테스트로 나뉘어 bot.js 가 줄어듦

## 6. 정하지 않은 것

- 우선순위 숫자의 세부값 (특히 사냥 vs 시킨 일: 지금은 시킨 일 중엔 사냥 안 함, 단 몹이 바로 붙으면 반격)
- 여러 봇이 함께 하는 일(같은 상자 쓰기, 역할 나누기)을 Brain 위에 둘지 – 이번 계획 범위 밖
