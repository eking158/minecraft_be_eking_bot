---
name: bot-feature
description: Checklist for adding or changing a bot task/command in be-friend-bot (new !command, AFK behaviour, mob combat, building, nether road, item hauling/chests, portal, Discord/web reporting). Use before writing code for any new bot ability or behaviour change, so the mock test, README, chat/Discord routing and live verification are not forgotten.
---

# Add or change a bot ability

## Before coding
- Find the nearest existing feature in `bot.js` (grep the `!command` name in the command switch, and its task loop) and copy its shape: cancellable task, `!stop`/status support, progress to Discord, short replies in game chat.
- Read the `bedrock-server-quirks` memory: inventory slot names (`hotbar`/`inventory`, chest `container`, barrel `barrel`), offhand slot 1 with inventory open, armor via click_air, `dimension_change_ack`, no slot update after pickup (`inventory_mismatch` to resync), placed blocks resend whole inventory. Do not "simplify" these away.
- Movement goes through `pathfinder.js`/`world.js`; reuse them rather than new movement code.

## Behaviour rules this project follows
- Game chat: only command answers, item requests, morning/night notices; everything else to Discord (`!chat quiet|all`).
- Long tasks must survive: low tool durability (stop at ≤5%), hunger (eat), death (respawn, recover loot, possibly in another dimension), lava/water, mobs (fight back, but not name-tagged mobs).
- Remember places per world (and per dimension) in `data.json` via the existing helpers; with the manager, places are shared through `manager.json`.
- Korean user-facing text; particles 을/를, 이/가 must match — use `withEul(word)` / `withI(word)` in bot.js.

## Done means
1. A test in `test/` using `test/mock.js` (fake server, real encoder) covering the happy path and one failure path; name it `test/<x>-test.js` with a web port no other test uses (`npm test` picks it up on its own).
2. The tests of what changed, and of what shares its code, pass (`npm test -- <word>…`). The whole `npm test` only when the user asks; say what was not run.
3. README.md `## 명령어` documents the command (Korean, same style).
4. Web page (`status.html`) / Discord updated if the feature has state worth showing.
5. Live check with the `bot-live-test` skill on `bot_test`; new server behaviour recorded in memory.
6. Commit message in Korean, one line summary like the existing history.
