# DESIGN.md

웹 UI를 만들거나 고칠 때 따르는 기준이에요. 지금 코드에 있는 값만 적었어요. 코드에서 서로 어긋나는 값은 맨 아래 [지금 어긋난 곳](#지금-어긋난-곳)에 따로 모았으니, 새 UI에서는 본보기로 삼지 않아요.

| 화면 | 파일 | 모양 |
|---|---|---|
| 봇 페이지, 지도 탭(`/map/`), 월드 열기 탭(`/host/`) | `status.html` 하나 | 마인크래프트 GUI |
| 로그인 | `webguard.js` 의 `LOGIN_PAGE` | 따로 만든 단순한 카드 ([아래](#로그인-화면과-폰-바로가기)) |
| 폰 바로가기 | `webapp/index.html` | 스타일 거의 없음 ([아래](#로그인-화면과-폰-바로가기)) |

`webapp.js` 는 폰 바로가기 페이지를 올리기만 하고, `webassets.js` 는 게임 그림(`mc/…`)을 주고, `manager.js` 와 `bot.js` 는 `status.html` 을 그대로 보내요. 이 파일들에는 UI 스타일이 없어요.

## 바탕

- 마인크래프트 화면처럼: 흙 배경 위의 회색 판, 2px 검은 테두리, 안쪽 입체 그림자, 직각 모서리, 픽셀 글꼴. 움직임 효과(`transition`, `animation`)는 쓰지 않아요.
- `status.html` 의 CSS는 두 겹이에요. 앞쪽은 옛 모양(배치와 크기), `Minecraft look` 주석부터가 지금 모양이고 앞의 색, 테두리, 모서리를 덮어써요. **새 규칙은 `Minecraft look` 뒤에 넣고, 앞쪽의 색과 둥근 모서리는 베끼지 않아요.**
- 테마는 하나예요. `prefers-color-scheme: dark` 에도 같은 값이 들어 있어서 밝은 모드와 어두운 모드의 화면이 같아요.

## 색

### 변수 (실제로 적용되는 값)

| 변수 | 값 | 쓰임 |
|---|---|---|
| `--card` | `#c6c6c6` | 카드 판 |
| `--bg` | `#8b8b8b` | 판 안에서 한 단계 어두운 바탕 (`.pstep`) |
| `--text` | `#2b2b2b` | 본문 글씨 |
| `--muted` | `#4f4f4f` | 보조 글씨 (`.sub`, `.group`, `.legend`) |
| `--line` | `#8b8b8b` | 1px 구분선 |
| `--ok` / `--bad` / `--warn` | `#2f7d1e` / `#b3261e` / `#9a6a00` | 됨 / 안 됨·위험 / 중간 상태 (밝은 판 위에서) |
| `--accent` | `#3a56b8` | 강조 테두리 (`.pstep.on`) |
| `--hi` / `--lo` | `#ffffff` / `#555555` | 카드의 밝은 모서리 / 어두운 모서리 |
| `--slot` / `--slotHi` / `--slotLo` | `#8b8b8b` / `#ffffff` / `#373737` | 인벤토리 칸 |

### 변수 없이 되풀이해서 쓰는 값

| 값 | 쓰임 |
|---|---|
| `#000` | 판·버튼·칩의 2px 테두리, 입력 칸 바탕 |
| `#3f3f3f` | 제목 글씨(`h2`, `h3`), 흰 글씨의 그림자 |
| `#b4b4b4` | 누르는 타일과 칩의 바탕 |
| `#a8a8a8` | 카드 안 목록과 묶음 사이의 선 |
| `#6f6f6f` / `#59639c` | 버튼 바탕 / 마우스를 올렸을 때 |
| `#4a4a4a` / `#7a2c24` | 삭제·끊기 버튼 바탕 / 마우스를 올렸을 때 |
| `#498127` / `#3d6c20` | 주 버튼 바탕 / 마우스를 올렸을 때. `#498127` 은 체크박스와 라디오 버튼에도 써요 |
| `#a6a6a6` | 칸에 마우스를 올렸을 때 |
| `#e0e0e0` / `#a0a0a0` | 입력 칸의 글씨 / 테두리 |
| `#ffe27a` | 어두운 판 위의 강조: 봇 이름, 좌표, 지도에서 고른 곳 |

### 바탕에 맞는 글씨색

| 바탕 | 글씨 | 보조 글씨 | 됨 / 안 됨 |
|---|---|---|---|
| 회색 판 (`.card`, `.mcdlg`) | `--text` | `--muted` | `--ok` / `--bad` |
| 어두운 판 `rgba(0,0,0,.78)` (`.mappick`, `.mapbots .mb`, `.log ol`, `.invlog`) | `#fff` (기록은 `#e8e8e8`) | `#d0d0d0` 또는 `#a8a8a8` | `#8fe07a` / `#ff9a8a` (기록은 `#7cfc5a` / `#ff7b6b`) |
| 흙 배경 (`header`, `#botTools`) | `#ffffff` | `#d0d0d0` | `#7cfc5a` / `#ff6b5a` |

흙 배경은 `#3b2a1e` 위에 `mc/tex/blocks/dirt.png` 를 64px로 깔고 `rgba(0,0,0,.55)` 를 덮은 거예요. `.sub`, `.ok`, `.err` 의 기본색은 회색 판용이라, 어두운 바탕에 둘 때는 `.mappick .picksave .sub` 처럼 그 자리의 색을 따로 정해요.

### 지도 표시색

2D 지도는 canvas에 직접 그리고, 범례(`.legend`)에 같은 색을 손으로 적어요. 하나를 바꾸면 둘 다 바꿔요.

| 표시 | 색 |
|---|---|
| 이 봇 / 다른 봇 화살표 | `#ffffff` / `#facc15` (지도 탭에서는 모두 `#ffffff`) |
| 적대 몹 / 중립 몹 / 동물 테두리 | `#c0261b` / `#d08a10` / `#202020` |
| 걷는 경로 / 가는 곳 | `#22d3ee` / `#ef4444` |
| 지킬 자리 | `#16a34a` |
| 장소 / 지옥문 / 상자 | `#a855f7` / `#d946ef` / `#a0522d` |
| 농경지 (2D, 테두리만) | `#65a30d` |
| 3D의 장소 / 지옥문 / 상자 반투명 블록 | `#22c55e` / `#d946ef` / `#fb923c` (채움 18%, 테두리 100%) |
| 지옥 도로 블록 | `#ffc828` |
| 고른 곳 | `#ffe27a` |
| 작업 범위 (파기·채우기·블록 교체·벌목) | `#fb923c` (채움 18%, 테두리 100%. 2D에서 고르는 중일 때는 채움 30%. 3D에서는 땅에 가려지지 않아요) |

블록 색은 `BLOCK_COLORS`, 계획 블록 종류의 색은 `.pstep[data-t=…]` 의 `--pc` 에 있어요.

## 글꼴

- 글꼴: `'Galmuri11', system-ui, "Noto Sans KR", sans-serif`. 굵기 파일은 보통(400)과 굵게(700)뿐이라 `600` 도 굵게로 보여요. 로그인 코드(`.code`)만 고정폭 글꼴이에요.
- 본문은 14px, 줄 높이 1.5. 한국어는 단어 단위로 줄을 바꿔요 (`body` 의 `word-break: keep-all`).

| 크기 | 쓰는 곳 |
|---|---|
| 22px | 페이지 제목 `h1`, 큰 값 `.big` |
| 16px | 대화창 제목 `.dlghead b`, 계정 이름 `.acct-name` |
| 14px | 본문, 카드 제목 `h2`(700), 봇 탭, 입력 칸 |
| 13px | 버튼, 보조 글씨 `.sub`, 소제목 `h3`, 칩, 기록, 대화창 줄 `.cdrow` |
| 12px | 타일의 좌표 `.cc`, 범례, 칸의 개수, 탭 안의 둘째 줄(`.gt`, `하는 중`) |
| 10px | 인벤토리 칸 안의 번호와 이름, 3D 지도 연결 표시(좁은 화면) |

- 바뀌는 숫자와 좌표에는 `font-variant-numeric: tabular-nums` (`.num`, `.pcoord`, `.cc`, `.xyz`).
- 버튼과 어두운 바탕의 글씨에는 `text-shadow: 1px 1px 0 #3f3f3f`, 머리글은 `2px 2px`. 회색 판 위 글씨에는 그림자가 없어요.

## 간격, 모서리, 그림자

- 간격은 4px 단위예요 (4, 8, 12, 16, 20). 작은 조각 안에서만 1~2px 을 써요. 카드 사이는 12px, 줄바꿈되는 줄은 `세로 가로` 로 따로 정해요 (`.row` 는 `8px 16px`).
- 안쪽 여백: 카드와 대화창 `12px 16px`, 어두운 판과 타일 `8px`, 버튼 `4px 12px`, 탭 `4px 16px`, 입력 칸 `4px 8px`.
- 버튼, 입력 칸, `<select>` 의 높이는 모두 32px(전역 `min-height`), 칩의 ✕ 는 24px 이에요.
- `main` 은 폭 1100px까지, 여백 `20px 16px 40px`. 지도 탭은 폭 제한이 없어요.
- 모서리는 `0`. 둥글게 하는 것은 상태 점, 범례의 점, 3D 조이스틱·점프 버튼(50%)이에요.
- 테두리는 `2px solid #000`. 입력 칸은 `#a0a0a0`, 지도에서 누른 자리의 창(`.mappick`)은 `#ffe27a`, 인벤토리 칸은 테두리 없이 그림자만.
- 입체 그림자는 항상 왼쪽 위와 오른쪽 아래 한 쌍이에요.

| 모양 | `box-shadow` |
|---|---|
| 튀어나온 판·타일 | `inset 2px 2px 0 #fff, inset -2px -2px 0 #555` |
| 버튼 | `inset 2px 2px 0 #aaaaaa, inset -2px -2px 0 #3f3f3f` |
| 주 버튼 | `inset 2px 2px 0 #8fd067, inset -2px -2px 0 #2c4f17` |
| 누르고 있는 버튼 | `inset 2px 2px 0 #2b2b2b, inset -2px -2px 0 #aaaaaa` (빛과 그늘을 뒤집어 눌려 들어간 모양) |
| 파인 칸 | `inset 2px 2px 0 var(--slotLo), inset -2px -2px 0 var(--slotHi)` |

- 게임 그림에는 `image-rendering: pixelated`. 크기: 글씨 옆 16px(`.tabIco`), 타일 28px(`.placeIco`, `.chestIco`), HUD 18px(`.icons i`), 칸 안 72%(`.slot .icon`).

### 화면 폭

기본은 줄바꿈과 `auto-fit` / `auto-fill` 로 맞추고, 모자란 곳만 미디어 쿼리를 써요.

| 조건 | 바뀌는 것 |
|---|---|
| `max-width: 560px` | 인벤토리 칸이 폭에 맞게 줄고, `.kv` 가 한 열, `.ptable` 의 버튼이 다음 줄로 |
| `min-width: 880px` | `#workCard` 가 두 칸 폭 |
| `pointer: coarse` | 3D 전체 화면에서 조이스틱과 점프 버튼 |

가로 스크롤은 `html, body` 에서 막혀 있어요. 넘칠 수 있는 줄에는 `flex-wrap: wrap`, 글자가 잘려야 하는 칸에는 `min-width: 0` 을 넣어요.

## 컴포넌트

### 카드

`.grid` 안에 `<section class="card">`. 전체 폭이면 `wide` 를 더해요. 제목은 `h2` 에 이름만 적고, 설명은 그 아래 `<div class="sub note">` 에 문장으로 적어요. 제목 안의 `<span class="sub">(…)</span>` 은 바뀌는 상태나 아주 짧은 말에만 써요. 긴 도움말은 `<details class="help sub">` 로 접고 한 가지를 한 `<p>` 에 적어요. 카드 안을 여러 묶음으로 나눌 때는 `.cmsec` + `h3`, 체크박스 묶음의 이름은 `.group`.

```html
<section class="card wide" id="xCard">
  <h2>제목</h2>
  <div class="sub note">설명 문장이에요.</div>
  <div class="row"><label>값 <input type="number" id="x"> 블록</label></div>
  <div class="savebar"><button type="button" class="primary" id="xSave">저장</button><span id="xMsg"></span></div>
</section>
```

어느 화면에 보일지는 클래스로 정해요.

- `maponlyshow` / `maponlyhide`: 지도 탭에서만 보이기 / 숨기기
- `managedhide`: 매니저 아래에서 숨기기
- `only2d` / `only3d`: 지도 방식별
- 지도 탭에 보일 새 카드는 `body.maponly .grid > section:not(…)` 목록에도 id를 넣어요.

### 버튼

- 기본 `<button type="button">`. 저장·시작처럼 그 자리의 주된 행동은 `primary`(초록), 삭제·끊기·끄기는 `danger`(`#4a4a4a` 바탕에 글씨 `#ffb4a8`).
- 버튼처럼 보이는 링크는 `.linkbtn`.
- 못 누를 때는 `disabled` (투명도 .5).
- 설명과 같은 일을 하는 게임 명령은 `title` 에 적어요: `title="멈춘 파기를 이어서 해요 (!dig)"`.
- 버튼 줄: 저장 줄 `.savebar`, 작업 버튼 `.workBtns`, 대화창 아래 `.cdact`.

### 고르기

| 용도 | 클래스 | 고른 표시 |
|---|---|---|
| 카드·대화창 안의 탭 | `.cdtabs` (작업 탭은 `#workTabs`, 차원 탭은 `.dimTabs`) | `on`: `--lo` 바탕 + 안쪽 흰 테두리 |
| 몇 개 중 하나 | `.watchpick` | `on`: 탭과 같아요 |
| 상자 고르기 (여러 개) | `.jobTiles` 안의 `.chestTile` | `aria-pressed=true`: 초록 바깥 테두리, 나머지는 투명도 .7 |
| 봇 탭 | `.botbar` > `a.bot-tab` (`.nm` 이름, `.gt` 상태, `.dot` 점) | `on` + `aria-current="page"` |

- 초록은 그 자리의 주된 행동(`primary`)에만 써요. 고른 것은 어두운 바탕과 흰 테두리로 보여요.
- 고른 버튼에는 `on` 과 함께 `aria-pressed` 를 넣어요.
- 아이콘은 이모지가 아니라 게임 그림이에요: `<img class="tabIco" src="mc/item/….png" alt="">`, 스크립트에서는 `gameIcon('item/…')`, 지옥은 `.portalIco`.
- 글씨는 바탕과 대비 4.5:1 이상으로 골라요. 마우스를 올렸을 때도 같아요.
- **자주 다시 그리는 곳(지도에서 누른 자리의 창)에는 `<select>` 대신 `.watchpick` 을 써요.** 다시 그려지면 고르기 전에 목록이 닫혀요. 새 갱신 타이머는 다른 타이머처럼 `Date.now() >= selectHold` 일 때만 그려요.

### 키보드

- 누르면 무언가 하는 `<div>`(인벤토리 칸, 지도 아래 봇 줄)는 `onclick` 대신 `pressable(칸, 할 일)` 로 만들어요. Enter와 Space도 들어요.
- 자주 다시 그리는 목록은 `replaceChildren` 대신 `swapKids(상자, 자식들)`, 칸이 많은 격자는 `swapSlots(…)`(Tab 한 번으로 들어가고 화살표로 옮김)로 바꿔요. 다시 그려도 포커스가 남아요.
- 포커스 표시는 브라우저 기본 테두리예요. 칸은 흰 테두리 안에 검은 테두리.

### 입력

- 색과 테두리는 전역 규칙이 `!important` 로 정해요(검은 바탕, 2px `#a0a0a0`, 포커스는 흰 테두리). 크기도 전역으로 같아서 새로 정할 것은 폭뿐이에요.
- 배치: 이름과 칸이 나란한 줄 `.row`, 이름·값 두 열 `.kv`, 한 줄 추가 폼 `.addplace`, 대화창 안 `.cdrow`, 작업·지도에서 누른 자리의 폼 `.picksave`.
- `<label>` 로 감싸고 단위는 칸 뒤에 글로 적어요. 이름표가 없는 칸은 `placeholder` 로 이름을 보여요 (거래 폼과 3D 지도의 창은 `aria-label` 도 넣어요). 좌표는 `x`, `y`, `z` 세 칸.
- 아이템 여러 개는 `itemPicker()` 를 써요 (`.picker`, `.chip`, `.pickadd`).

### 대화창

`<dialog class="mcdlg" aria-labelledby="…">` 를 `showModal()` 로 열어요. 폭은 600px까지, 배경은 `rgba(0,0,0,.6)`.

- 머리: `.dlghead` 에 아이콘, `<b>` 제목과 `.sub`, 닫기 버튼(`✕`, `title="닫기"`).
- 본문: `.cdrow`. 아래: `.cdact` 에 주 버튼 먼저, `danger` 삭제, `<span class="sp">`, 결과 글.
- 저장하지 않은 변경이 있으면 닫기 버튼과 `cancel` 이벤트(Esc) 둘 다에서 물어요.
- 되돌리기 어려운 일은 `confirm('…까요?')`, 이름 하나만 받을 때는 `prompt()`.

### 목록과 칸

- 간단한 목록: `<ul>` 을 `list(target, rows, 빈 글)` 로 채워요. 왼쪽은 이름, 오른쪽은 `.num`.
- 이름과 좌표가 있는 것(장소, 지옥문, 상자): `.chestGrid` 안에 `button.chestTile`(아이콘 + `.cn` 이름 + `.cc` 좌표). 누르면 대화창이 열려요.
- 줄마다 버튼이 있는 결과: `.ptable` (`.pname`, `.pcoord`, `.pact`).
- 인벤토리: `.slots` 안에 `.slot` (`.icon` 그림, `.c` 개수, `.n` 번호, `.dur` 내구도). 상태는 `filled`, `empty`, `food`, `ench`, `sel`. 그림이 없으면 이름(`.i`)으로 바뀌어요 (`itemIcon()`).
- 시간순 기록: `.log ol`, `.invlog` 의 어두운 판.
- 비어 있을 때: `el('div', 'empty', '저장된 장소가 없어요')` 처럼 빈 이유를 적어요.
- 긴 부가 정보는 `<details>` 로 접어요.

### 알림

토스트는 없어요. 결과는 누른 버튼 옆이나 카드 아래의 `#…Msg` 에 적어요.

1. 보내는 중: 클래스를 비우고 `…` (또는 `저장 중…`)
2. 됐을 때: `ok` + `저장했어요`
3. 안 됐을 때: `err` + 서버가 준 이유 (`err.message`)

서버로 보내는 것은 `post(url, body)` 를 쓰면 실패가 예외로 와요. 접속 상태는 머리글의 `.status.on` / `.off`, 봇마다의 상태는 `.dot.ok` / `.mid` / `.bad` 로 보여요.

### 숨기기

`hidden` 속성은 `display: flex` 나 `grid` 를 정한 클래스(`.row`, `.addplace`, `.workBtns`, `.savebar`, `.cdrow`, `.cdact`, `.cdtabs`, `.watchpick`, `.slots`, `.kv`, `.chips`, `.linkbtn` 등)에서는 듣지 않아요. `.mcdlg` 와 `#commonCard` 안에서만 듣게 해 두었어요. 다른 곳에서는 `.mappick[hidden] { display: none; }` 처럼 규칙을 함께 넣어요.

### 문구

- 한국어 `~해요` 체로 짧게. 버튼은 하는 일(`저장`, `이어서 하기`, `멈추기`), 확인은 `…까요?`.
- 여러 정보를 한 줄에 이을 때는 ` · `, 값이 없으면 `–`, 뒤에 입력이 더 나오는 버튼은 `…` 로 끝내요 (`복사…`).

## 로그인 화면과 폰 바로가기

`status.html` 의 변수와 클래스를 쓰지 않는 독립된 페이지예요.

- **로그인** (`webguard.js`): 밝은 모드와 어두운 모드가 따로 있어요. 글꼴 `15px/1.5 system-ui`, 카드 폭 320px·여백 24px·모서리 12px·그림자 `0 2px 12px #0002`, 입력 칸과 버튼은 전체 폭·여백 10px·모서리 8px.

| 변수 | 밝은 모드 | 어두운 모드 |
|---|---|---|
| `--bg` | `#f4f5f7` | `#15171a` |
| `--card` | `#fff` | `#1f2226` |
| `--fg` | `#1d1f23` | `#e8eaed` |
| `--muted` | `#6b7280` | `#9aa0a6` |
| `--accent` | `#2f7d4f` | `#4caf78` |
| `--err` | `#b42318` | `#f97066` |

- **폰 바로가기** (`webapp/index.html`): `color-scheme: light dark` 와 브라우저 기본색, `16px/1.5 system-ui`, 가운데 정렬, 간격 12px, 아이콘 96px. 매니저와 떨어진 곳(GitHub Pages)에서 열리므로 `mc/…` 그림을 쓸 수 없어요.

## 지금 어긋난 곳

아직 고치지 않은 것들이에요. 고치면 여기서 지워요.

**보이는 문제**

- 회색 판(`#c6c6c6`) 위의 `--ok`(3.0:1), `--warn`(2.8:1), `--bad`(3.8:1) 글씨와 칸의 번호 `.slot .n`(2.4:1), 개수 `.slot .c`(3.4:1)는 대비가 낮아요.
- `hidden` 이 안 듣는 곳: `#botbar`, `#botTools`, `#commonNote`. 매니저 없이 봇 하나만 켠 페이지에도 `이 봇 다시 켜기` 같은 버튼이 보여요.
- 오류인데 빨갛지 않음: `#connMsg`, `#botToolsMsg`, `#fishMsg`, `#planMsg`, `#hostMsg`, `#hostUpMsg`, `#wsMsg`, 터널을 켜고 끌 때의 `#cmWebMsg` 는 실패해도 글만 바꾸고 `err` 를 넣지 않아요.
- 고른 버튼에 `aria-pressed` 가 없는 탭: `#listTabs`, `.dimTabs`, 상자 대화창의 `넣을 것`/`뺄 것`, 지도의 `2D`/`3D`.

**크기와 간격**

- 알림 글씨: `.sub` 가 붙은 `#…Msg` 는 13px인데 `err` 로 바뀌면서 `sub` 가 빠져 14px이 돼요. `#pdMsg`, `#cdMsg`, `#chestMsg` 등은 처음부터 14px, `#placeMsg`, `#portalMsg`, `#blockMsg`, `#saveMsg` 는 id 규칙으로 13px이에요.
- 좁은 화면 기준이 560px, 520px(`#jobTabs`), 500px(`#v3dNet`) 세 가지예요.
- `margin-top` 을 `style="…"` 로 직접 적은 곳이 많아요 (4, 8, 16px).

**색과 모양**

- 변수와 같은 값을 직접 적은 곳: `.mcdlg` 와 `.cdcats .on` 의 `#c6c6c6`, `.num` 과 `.cc` 의 `#4f4f4f`, `.chestTile` 의 `#2b2b2b`, 여러 곳의 `#8b8b8b`.
- 고른 표시의 초록이 `#498127`(`.cdgrid`) 와 `#3c8527`(`.jobTiles`) 두 가지예요.
- 어두운 바탕용 초록이 `#7cfc5a`, `#8fe07a`, `#e0ffd4`, 빨강이 `#ff6b5a`, `#ff7b6b`, `#ff9a8a` 세 가지씩이에요.
- 내구도 막대는 `--ok` 다음 단계가 `--warn`, `--bad` 가 아니라 `#d9a400`, `#d33` 이에요.
- 지옥문 색 `#d946ef` 는 2D 지도 범례에 없어요. 3D 지도의 이름표는 장소 초록, 지옥문 보라, 상자 갈색이라 2D의 장소 보라와 달라요.
- 로그인 화면은 봇 페이지와 모양, 글꼴, 초록색이 모두 달라요.

**쓰이지 않는 CSS**

- `.bar`(`.food`, `.air`), `.mapwrap`, `.chestRow`, `.ptable .coords`, `:root[data-theme]`. `--chip` 은 `.chip` 이 `#b4b4b4` 로 덮어써서 쓰이지 않아요.
