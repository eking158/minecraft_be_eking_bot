# 몹 종류(변종) 구분 기록

지도에서 같은 몹의 다른 종류(한대 돼지, 샴 고양이 등)를 구분하는 값과 그 출처. 코드는 `bot.js` 의 `VARIANT_OF` / `VARIANT_KO` /
`mobVariant()`, 지도 그림은 `status.html` 의 `VARIANT_TEX`.

서버가 보내는 값은 두 가지예요.
- **몹 정보(metadata)**: `variant`, `mark_variant`, `color` 번호
- **몹 속성(properties)**: 서버가 접속 때 몹마다 속성 이름과 값 목록을 보내고(`sync_entity_property`), 몹이 나타날 때 번호로 보내요
  (`add_entity` / `set_entity_data` 의 `properties.ints`). 봇은 이름으로 바꿔 `mob.props` 에 둬요.

봇은 새 조합을 처음 볼 때 로그에 한 줄 남겨요: `[mob] 몹 종류 값: pig v=0 m=0 {"climate_variant":"cold",...} → 한대 돼지`.
아래 "직접 확인" 이 아닌 것은 그 줄로 맞는지 확인하면 돼요.

출처
- **직접**: 2026-12-18 2025 Survival 의 eking_base 에서 bot_3 이 받은 값
- **Mojang**: [bedrock-samples](https://github.com/Mojang/bedrock-samples) `behavior_pack/entities/<몹>.json` 의 component group 값
- **MS Learn**: [vanilla behavior pack 예시](https://learn.microsoft.com/en-us/minecraft/creator/reference/source/vanillabehaviorpack_snippets/entities/cat)

| 몹 | 값 | 종류 (번호: 이름) | 출처 | 직접 확인 |
|---|---|---|---|---|
| 돼지·소·닭 | 속성 `climate_variant` | temperate 온대, warm 열대, cold 한대 | 직접 | ✅ 셋 다 |
| 고양이 | `variant` | 0 흰, 1 턱시도, 2 주황, 3 샴, 4 브리티시 쇼트헤어, 5 삼색, 6 페르시안, 7 랙돌, 8 얼룩, 9 검은, 10 젤리 | MS Learn | ✅ 0~10 모두 받음 (이름 대응은 문서) |
| 늑대 | `variant` | 0 창백한, 1 잿빛, 2 검은, 3 밤색, 4 적갈색, 5 눈, 6 점박이, 7 줄무늬, 8 숲 | Mojang | 0·1·2·3·8 받음 |
| 말 | `variant` + `mark_variant` | 털: 0 흰, 1 크림색, 2 밤색, 3 갈색, 4 검은, 5 회색, 6 진갈색 / 무늬: 0 없음, 1 흰 발, 2 흰 얼룩, 3 흰 점, 4 검은 점 | MS Learn | 털 0~6, 무늬 1~4 받음 |
| 라마·떠돌이 상인 라마 | `variant` | 0 크림색, 1 흰, 2 갈색, 3 회색 | MS Learn | 0~3 받음 |
| 여우 | `variant` | 0 붉은(이름 그대로), 1 흰(눈 여우) | MS Learn | 0·1 받음 |
| 무시룸 | `variant` | 0 빨간, 1 갈색 | MS Learn | 0·1 받음 |
| 판다 | `variant` | 0 보통, 1 게으른, 2 걱정 많은, 3 장난꾸러기, 4 갈색, 5 약한, 6 공격적인 (보이는 성격; 유전자는 따로) | MS Learn | 1·4 받음 |
| 앵무새 | `variant` | 0 빨간, 1 파란, 2 초록, 3 하늘색, 4 회색 | MS Learn | ❌ 아직 못 봄 |
| 토끼 | `variant` | 0 갈색, 1 흰, 2 검은, 3 흰 얼룩, 4 금색(사막), 5 소금후추 | MS Learn | ❌ |
| 아홀로틀 | `variant` | 0 분홍(lucy), 1 청록, 2 금색, 3 야생, 4 파란 | MS Learn | ❌ |
| 개구리 | `variant` | 0 온대, 1 한대, 2 열대 | MS Learn | ❌ |
| 염소 | `variant` | 0 보통(이름 그대로), 1 울부짖는 (겉모습은 같음) | Mojang `goat.json` (직접 열어 확인) | 0·1 받음 (울음소리와 맞는지는 확인 못 함) |
| 주민 | `variant` (직업) | 0 직업 없는, 1 농부, 2 어부, 3 양치기, 4 화살 제조인, 5 사서, 6 지도 제작자, 7 성직자, 8 갑옷 제조인, 9 무기 대장장이, 10 도구 대장장이, 11 도살업자, 12 가죽 세공인, 13 석공, 14 멍청이 | MS Learn, Mojang | 0·1·3·4·5·6·7·11·12·14 받음 |
| 주민 | `mark_variant` (바이옴 옷) | 0 평원, 1 사막, 2 정글, 3 사바나, 4 눈, 5 늪, 6 타이가 | Mojang `villager_v2.json` (직접 열어 확인) | 0(평원)만 받음 — 2025 Survival 주민은 모두 평원 |
| 양 | `color` (털색) | 염료 순서 0 흰 … 14 빨간, 15 검은 | MS Learn (0·6·7·8·12·14·15 만 나옴, 나머지는 염료 순서) | 흰·회색·회백색·검은 받음 |
| 좀비 앵무조개 | 속성 `variant` | default 보통, coral 산호 | Mojang (`zombie_nautilus.json`, 1.26.70) | ❌ 근처에 없었음 |

그림
- 종류마다 그림이 있는 몹: 돼지·소·닭(최신 26.1 그림), 고양이·늑대·라마·여우·무시룸·판다(1.21.4 그림). 얼굴 자리는 눈으로 확인했어요.
- 주민: 얼굴 오른쪽 아래에 사는 바이옴을 작은 아이템 그림(배경 없음)으로 겹쳐요 — 평원 밀, 사막 선인장, 정글 코코아콩, 사바나 아카시아 묘목,
  눈 눈덩이, 늪 파란 난초, 타이가 달콤한 열매. 진짜 바이옴 옷 그림은 정면 얼굴에서 거의 차이가 안 나서(사막 터번 정도) 쓰지 않았어요.
  이름은 "사막 사서 주민" (바이옴 + 직업).
- 말·토끼·앵무새·아홀로틀·개구리·염소·좀비 앵무조개·양: 그림은 그대로(스폰알 / 기본 얼굴)이고 이름만 나뉘어요.
  말과 토끼는 텍스처에서 얼굴을 깔끔하게 잘라내지 못했어요.

아직 안 한 것
- 열대어: 무늬(`mark_variant`)와 두 가지 색(`color`, `color2`) 조합이라 이름이 너무 많아서 나누지 않았어요.
- 무시룸의 `mark_variant`(갈색 무시룸이 먹은 꽃)는 겉모습과 관계없어서 쓰지 않아요.
- 돼지·소·닭·늑대·고양이의 `sound_variant` 속성(울음소리)도 겉모습과 관계없어서 쓰지 않아요.
