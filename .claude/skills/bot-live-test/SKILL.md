---
name: bot-live-test
description: Live-test be-friend-bot on the real Bedrock server — list/restart the bots under manager.js, send them !commands through the internal /api/console, wait on and read their logs, and set up scenes with bot_3's cheats safely. Use whenever a change to bot.js/pathfinder.js/world.js must be checked in game (AFK, mob fighting, building, nether road, portals, item hauling, chests, boats), when the user says "다시 켜줘"/"테스트해봐", or when diagnosing what a bot did from its logs.
---

# Live test the bots

Bots run as `node bot.js` children of `node manager.js`; each has `BOT_ALIAS` (bot_main, bot_1 … bot_5), an internal web port on 127.0.0.1 and a `BOT_WEB_KEY`. Logs: `bots/<alias>/logs/<UTC date>.log`.

Use the helper (it reads key/port from /proc at run time; never print or paste the key, never type the user's web password):

```bash
S=.claude/skills/bot-live-test/scripts/botctl.sh
$S list                                 # alias, pid, port
$S cmd bot_3 '!status'               # any terminal/chat command; replies within 1s come back
$S status bot_3 | node -pe 'JSON.parse(require("fs").readFileSync(0)).connected'
$S wait bot_3 '지옥문 이동 (성공|실패)' 300   # block on a NEW log line (run long waits in background)
$S log bot_3 80
$S restart bot_3                     # TERM → manager respawns it
```

## Loop

1. The tests of what changed must pass first (`npm test -- <word>…`, offline mocks, see `test/mock.js`); the whole suite only when the user asks. `node --check bot.js` for a quick syntax check.
2. Restart as little as possible: see "Restarting" below.
3. After restart wait for the connect line in the log before sending commands. A bot with no saved target joins the first open world.
4. Drive with `cmd`, observe with `wait`/`log`. Read logs yourself; don't ask the user to paste them.
5. When the server behaves differently from what protocol docs suggest, fix the code AND record the verified behaviour in the `bedrock-server-quirks` memory (date, world, exact packet/status codes).

## Restarting: only when the change needs it

Look at which files changed since the running process started, and take the smallest row that covers them all:

| Changed | What applies it |
|---|---|
| `status.html` | reload the page. No restart |
| `README.md`, `docs/`, `test/`, `.claude/` | nothing |
| `bot.js`, `core/`, `tasks/`, or a module only the bots load | `$S restart <bot>`, only the bots that need it |
| `manager.js`, or a module it loads (`grep "require('./" manager.js`, and what those load) | restart the manager; a module both load needs only this, since it restarts the bots too |

A manager restart is the expensive one. Every one of them:
- gives the tunnel a new address, which Cloudflare may take 10 minutes or more to register, or never does (2026-12-30: the user's shortcut link was dead each time). `!tunnel off/on` does the same. While an address is still being registered, restarting again starts the wait over.
- logs the user out of the web page, drops every bot and closes the hosted world.

So:
- Never restart the manager on your own initiative. If a change needs it, say so and let the user pick the moment; collect such changes into one restart.
- The user asks to restart ("다시 켜줘", "커밋 후 재시작") and the change needs less than what they named: say in one line what is enough, do that, and offer the manager restart. They ask again, or name the manager knowing the cost: do it.
- The user asks for a manager restart that is needed: say first that the link will be down for a while, then do it.
- A bot restart leaves the tunnel and the login alone, but the bot leaves its world for 10 to 20 seconds. Check it is idle first; bot_1 and bot_main are in a world with real players, so restart those two only on the user's word.

How: C-c in the tmux session `bots` (it saves the hosted world), then `tmux new-session -s bots "npm run manager"` in a terminal tab, then `!host start bot_test bot_2 bot_3 bot_4`.

## Cheats (bot_3, in bot_test only)

Test with bot_2, bot_3 and bot_4 in `bot_test`, the world this PC hosts (`!host`, through bot_5). bot_3 is operator there: use it to set up scenes (`/give`, `/tp`, `/setblock`, `/fill`, `/summon`, `/time set`).
- Never use cheats in a world with real players (e.g. "2025 Survival").
- Never an unscoped selector: always `@e[type=...,x=..,y=..,z=..,r=..]` — an unscoped `/kill @e[type=cow]` once killed the world's cows.
- bot_1 and bot_main are in the world with real players: never drive them for tests. bot_2 is often there too, by the user's order: check `world` in its status before every test.
- Look before you change blocks or move a bot: read the cells first (`$S get bot_3 '/api/block?x=&y=&z='`), and `/tp` only into open ones. In rock a bot suffocates within seconds and loses what it carries (2026-12-30).
- What the bot does itself (the task under test) it must do without cheats — that is the real test.
- Undo test setup you changed (e.g. a removed `!stay`, test chests) or write it in the pending-work memory.

## Reporting

Tell the user (in Korean) what was verified live vs. only in mocks, with the log lines that prove it. Unverified = say so.
