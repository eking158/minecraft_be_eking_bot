---
name: korean-report
description: Every message to the user in this project is in Korean — progress reports, test results after each fight, analyses, questions, the final message of a turn, and wrap-up recaps. Use whenever writing anything the user will read, especially periodic or per-fight reports during long live tests, and before sending any report written after reading English logs or tool output.
---

# Report in Korean

The user reads everything over Remote Control and asked, more than once, that every answer be in Korean. An English report has slipped out after long stretches of English logs and tool output; that is the moment to check.

## Rules

- Write every user-facing message in Korean: status reports, per-fight reports, tables, analyses, questions, the wrap-up recap and the closing message.
- Keep code, identifiers, file paths, commands, log lines and numbers as they are; explain them in Korean.
- Before sending a report, read its first sentence: if it is not Korean, rewrite the whole message in Korean.
- Particles must match the word (을/를, 이/가, 은/는, 으로/로).
- Commit messages are Korean too (CLAUDE.md), one line in the style of the history.

## Per-fight reports during live tests

One short block per fight, in Korean:

1. 결과 한 줄: 몇 번째 판, 장소, 시간대, 승리/패배, 걸린 시간, 연승·전체 승수.
2. 봇별 표: 맞은 해골, 우유, 황금사과, 화살, 최저 체력 (리스폰 시험이면 죽은 횟수·다시 받은 물품).
3. 졌거나 이상했던 점의 원인 (로그로 확인한 것만), 고친 것과 확인하지 못한 것.
4. 다음 판이 무엇인지.
