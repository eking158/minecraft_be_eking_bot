---
name: bot-live-test
description: Live-test be-friend-bot on the real Bedrock server — list/restart the bots under manager.js, send them !commands through the internal /api/console, wait on and read their logs, and set up scenes with bot_main's cheats safely. Use whenever a change to bot.js/pathfinder.js/world.js must be checked in game (AFK, mob fighting, building, nether road, portals, item hauling, chests, boats), when the user says "다시 켜줘"/"테스트해봐", or when diagnosing what a bot did from its logs.
---

# Live test the bots

Bots run as `node bot.js` children of `node manager.js`; each has `BOT_ALIAS` (bot_main, bot_1, bot_2), an internal web port on 127.0.0.1 and a `BOT_WEB_KEY`. Logs: `bots/<alias>/logs/<UTC date>.log`.

Use the helper (it reads key/port from /proc at run time; never print or paste the key, never type the user's web password):

```bash
S=.claude/skills/bot-live-test/scripts/botctl.sh
$S list                                 # alias, pid, port
$S cmd bot_main '!status'               # any terminal/chat command; replies within 1s come back
$S status bot_main | node -pe 'JSON.parse(require("fs").readFileSync(0)).connected'
$S wait bot_main '지옥문 이동 (성공|실패)' 300   # block on a NEW log line (run long waits in background)
$S log bot_main 80
$S restart bot_main                     # TERM → manager respawns it
```

## Loop

1. `npm test` must pass first (offline mocks in `test/`, see `test/mock.js`). `node --check bot.js` for a quick syntax check.
2. Restart only the bots that need the new code (or when the user asks). Manager itself: restart only if manager.js changed — TERM `node manager.js`, then start `npm run manager` in a terminal tab.
3. After restart wait for the connect line in the log before sending commands. A bot with no saved target joins the first open world.
4. Drive with `cmd`, observe with `wait`/`log`. Read logs yourself; don't ask the user to paste them.
5. When the server behaves differently from what protocol docs suggest, fix the code AND record the verified behaviour in the `bedrock-server-quirks` memory (date, world, exact packet/status codes).

## Cheats (bot_main only)

bot_main ("Yee 158") is operator only in the `bot_test` world. Use it to set up scenes (`/give`, `/tp`, `/setblock`, `/fill`, `/summon`, `/time set`).
- Never use cheats in a world with real players (e.g. "2025 Survival").
- Never an unscoped selector: always `@e[type=...,x=..,y=..,z=..,r=..]` — an unscoped `/kill @e[type=cow]` once killed the world's cows.
- bot_1/bot_2 must accomplish tasks without cheats — that is the real test.
- Undo test setup you changed (e.g. a removed `!stay`, test chests) or write it in the pending-work memory.

## Reporting

Tell the user (in Korean) what was verified live vs. only in mocks, with the log lines that prove it. Unverified = say so.
