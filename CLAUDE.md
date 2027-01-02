# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

A Minecraft Bedrock Edition bot that joins a friend's world through Xbox friend invites (NetherNet). It is built on bedrock-protocol 3.61 and targets 1.26.60, with 1.26.70 added by hand. README.md is the user-facing reference and is written in Korean: config keys, every `!command`, web page, Discord, limits.

## Commands

```bash
npm test -- combat nav       # only tests whose file name contains a word
npm test                     # every test/*-test.js, in parallel (test/run-all.js, TEST_JOBS=1 for one at a time)
node test/spawncap-test.js   # run one test file directly
node --check bot.js          # quick syntax check
node tools/check-names.js    # finds names used but not defined, and bot.<name> missing from the kit
npm start                    # one bot (node bot.js)
npm run manager              # several bots under one web page and Discord channel (node manager.js)
```

There is no build step and no linter. Run the tests of what you changed and of what shares its code, and say which ones you left out; the whole suite takes long, so run it only when the user asks.

`develop` is the long-lived branch: branch from it, and open pull requests into it (GitHub's default is `main`, so pass `--base develop`).

## Architecture

- **bot.js** owns the connection and packet handlers, death and respawn, the task table, the body-action table (BODY), tick, and the web and Discord surfaces. Inside `start()` it builds a **kit**, `const bot = { get state () … }`. Every `core/*.js` and `tasks/*.js` module is `module.exports = function install (bot) { … return { exports } }`. bot.js calls each one as `require('./tasks/x')(bot)` and destructures the returned names, and the order of these calls matters.
  - Moving code between files: use `tools/split-task.js` (moves part of `start()` into a module) and `tools/move-decl.js` (moves a declaration and fixes up the kit and the returned names). Afterwards, run `tools/check-names.js`.
- **core/** holds the bot's foundation, not tasks:
  - `commands`: chat and terminal `!commands`
  - `movement`: navigation, doors, fleeing, stuck detection, biomes, air
  - `blocks`: digging, placing, line of sight, tools
- **tasks/** has one file per job: chest, portal, road, mine, recover, sleep, explore, escape, suicide, combat, boat, eat, armor, items, trade, stock, mapper, plan, drive, fish, farm.
  - `farm` (`!field`, `!farm`) runs alongside the Brain like the road (`data.farm.active`), and keeps no step: each tick looks at the field and picks the next thing.
  - `drive` (the 3D map's WASD / joystick, `POST /api/drive`) is the first row of BODY and moves the body itself; the Brain waits while `driving()`.
  - `plan` (block plans made on the web page, `!plan`, `!every`) runs outside the Brain: each block starts an existing job (startGoto, the chest job, the trade round, a `!command`) and `planTick` polls until it has ended. It is not cancelled by `cancelTasks()` (its own blocks call that); `!stop` stops it.
  - Supply chests belong to a job, not to a kind of item, and every bot in the world shares them: `jobChests(job)` (`road`, `mine`, `mineTo`, `dig`, `fill`, `chop`, `farm`, `farmTo`, `farmSeed`, `tradeTo`, `wither`) gives their names in the order they are opened. A new job goes into `JOB_CHESTS` in `bot.js` and into `cleanChests` in `manager.js`, which drops the ones it doesn't know. Each trade names its own source chests.
  - `stock` (`!stock`) buys armour for the supply chests when a supply trip finds one empty: a Brain job written as a generator (`run()` yields while a chest job or a trading round it started goes on). The cheapest-villager choice is in `trade` (`cheapest`).
  - `area` does `!dig` (`data.dig`), `!fill` / `!replace` (`data.fill`) and `!chop` (`data.chop`: logs only, with an axe) inside the road's loop, the way `mine` does.
  - `mine` (`!mine`: ancient debris in the nether, diamonds in the overworld; what differs is in its `KINDS` table) has no loop of its own: while `data.mine` is active, `workData()` in `road` returns it instead of `data.road`, and the road's loop does the lava, fights, supplies and deaths. `D.kind` tells the two apart; `mine` holds the tunnel's shape and what may be broken (`mayMine`). Diamonds start with a staircase: a leg with a `slope`, so a slice's floor is `floorAt(D, s)`, not `D.y`.
- **brain.js** decides what to do next: Job, Brain and Phases, with priorities, pausing and resuming, and jobs started by jobs.
- **pathfinder.js** plans paths and **world.js** holds the block map. Reuse these for movement instead of writing new movement code. **roadroute.js** plans long walks along the nether roads on the whole-world map, because the pathfinder only sees the terrain the server has sent; `core/movement` walks the points it returns.
- Pure helper modules that tests can load directly: `mobwatch.js`, `recipes.js` (the server's crafting recipes, and the plan for what a trade crafts itself), `spawncap.js` (mob-cap counting), `worldmap.js` (whole-world map), `webguard.js` (password, tunnel, and the web/login/`!webpass`/`!tunnel` code bot.js and manager.js share: `webSetup`, `guardRequest`, `readJson`), `configkeys.js` (the config keys the web page may change, and their check), `korean.js` (particles, on/off words), `webassets.js`. `discordlink.js` (Discord gateway/REST link) and `xboxaccount.js` (device-code login, account switch) are used by both bot.js and manager.js.
- **manager.js** `fork`s one `bot.js` per bot.
  - Each child gets `BOT_ALIAS`, an internal 127.0.0.1 web port and `BOT_WEB_KEY`, and uses its own folder `bots/<alias>/` (data.json, logs/, auth-cache/, optional config.json override).
  - The manager serves the single public web page behind a password and an optional cloudflared quick tunnel, and forwards requests to the bots. The tunnel is the random `trycloudflare.com` address only (the fixed-address token was removed on purpose); it needs `bin/cloudflared` (git-ignored) and a web password, and `web.tunnel: true` in `manager.json` turns it on again at start.
  - The phone shortcut (`webapp.js`, `!webapp`) is a GitHub Pages page that finds the tunnel's current address, which goes up encrypted. The key is the part of its link after `#`: never print or commit it.
  - Manager-only terminal commands (`!tunnel`, `!webpass`, `!webapp`, `!bots`, `!discord`, `!host`) are typed into the manager's own terminal; botctl only reaches the bots. The running manager rewrites `manager.json` from memory whenever its state changes, so edit that file only while the manager is stopped.
  - It routes Discord, so chat relays and alerts go out only once per world.
  - It merges every bot's `/api/map`, deduplicating mobs by unique id.
  - It shares places, chests and learned server behaviour through `manager.json`.
  - It can host a world on this PC (`!host`, the "월드 열기" tab): `bds.js` runs Mojang's Bedrock Dedicated Server from `bin/bds` (git-ignored). Bots join it directly over HTTP signalling (`bdssignal.js`), friends through their Xbox friends tab (`hostlink.js`). `worldsettings.js` edits `level.dat`, only while the world is closed.
- What applies a change: `status.html` a page reload; `bot.js`, `core/`, `tasks/` and modules only the bots load a restart of those bots; `manager.js` and the modules it loads a manager restart. That one changes the tunnel's address, logs the user out and closes the hosted world, so leave its moment to the user (details in the `bot-live-test` skill).
- The 3D map: `voxels.js` picks the blocks that show a face (in the bot's process, section by section between ticks), `models.js` turns block states and mobs into textured quads, and `status.html` draws them with three.js.
- **status.html** is the whole web UI in one file. A bot on its own reads it once at start; the manager reads it on every request, so under the manager a page reload is enough after editing it. Its timers (status every 2s, bot tabs, map) pause while a `<select>` is open, or the browser closes the list before a choice is made.
- **proto-1.26.70.js** adds protocol 2259 on top of the 1.26.60 data. Delete it once bedrock-protocol supports 1.26.70.
- The README section "1.26.65 접속 관련 우회 처리" lists other connection workarounds at the top of bot.js: PmsgId signalling, the login Nonce, `serverbound_loading_screen`, tick sync, and the subchunk-count change. Do not remove them, because the server silently ignores movement and item use without them.
- `config.json` is committed and shared by every bot; a bot under the manager can override some keys in `bots/<alias>/config.json` (the keys in `configkeys.js`). Runtime state is not committed: `data.json` (per-world places and settings), `manager.json`, `bots/`, `logs/`, `worldmaps/`, `worldfiles/`, `auth-cache/`. Never commit the auth caches.
- `docs/` holds design notes in Korean (the state-machine split plan, mob variant sources, Xbox web login and multi-bot).

## Tests

- `test/mock.js` `loadBot({ port, config })` loads the real bot.js against a fake connection; `tester(m.print)` gives `check(label, ok, extra)` and `done()`.
  - Every sent packet goes through the real 1.26.60 serializer, so a malformed packet throws.
  - `data.json` goes to a temp folder and log lines are dropped, but the bot's `logs/` folder is still the repo's real one (the mock sets `logKeepDays: 0` so it never deletes there). Anything new the bot writes to disk needs the same redirect (see `BOT_MAP_DIR` for the world map).
  - It has helpers to feed chunks (`m.sendTerrain`), chat (`m.say`) and entities, and `m.botState()` reads the live state. With `BOT_TEST` set, bot.js and some modules put internals on `global.__bot*` for tests.
  - The bot runs in real time (50 ms tick, real dig and walk times), which is why combat, escape and nav take 3 to 4.5 minutes each. Wait with `m.waitFor(pred, ms)`; keep fixed `m.wait(ms)` for checks that something does *not* happen.
- `test/fake-bot.js` fakes a bot for the manager tests.
- `mine-guard`, `mine-diamond`, `mine-lava`, `mine-water`, `mine-swept` and `mine-stuck` are scenes of `test/mine-test.js`, chosen with `MINE_SCENE`, in files of their own so they run at once.
- Tests run in parallel, so each test must use its own web port (18091, 18092, …, 18131, …), never one another file uses. Pick an unused one for a new test (`grep -ohE '\b18[0-9]{3}\b' test/*.js | sort -u`).
- Call `m.cleanup()` and `process.exit(failed ? 1 : 0)` at the end; the runner reads the exit code.
- Under full parallel load a slow real-time test (combat) can fail a timing check now and then; run that file alone before blaming a change.
- A new file named `test/<x>-test.js` is picked up by `npm test` on its own. If it takes over a minute, add it to `SLOW` in `test/run-all.js` so it starts first.

## Conventions

- Every message to the user (reports, analyses, questions, wrap-ups) is in Korean, even right after reading English logs. See the `korean-report` skill.
- All user-facing text is Korean: game chat, Discord, web, README, commit messages. Commit messages are a one-line Korean summary in the style of the existing history.
  - Particles must match the word, so use `withEul(word)`, `withI(word)`, `withRo(word)` (`bot.*` in the kit; they live in `korean.js`, with `withEun` and `onoff`).
- Game chat carries only command answers, item requests, morning and night notices and `!remind`. Everything else goes to Discord (`!chat quiet|all`).
- "No x-ray": the bot acts only on mobs and blocks it can see. The exception is movement, which uses the whole received map.
- Before any UI work (`status.html`, the login page in `webguard.js`, `webapp/index.html`), read `DESIGN.md` and follow it.
- New abilities: follow the `bot-feature` skill (`.claude/skills/bot-feature`). Checking changes on the real server: use the `bot-live-test` skill (`.claude/skills/bot-live-test/scripts/botctl.sh`).
- Live tests run in the hosted `bot_test` world with bot_2, bot_3 and bot_4; bot_3 gives the cheats (`/give`, `/tp`, `/summon` …). Every selector must be scoped (`@e[type=…,x=…,r=…]`). bot_1 and bot_main are in a world with real players: never drive them for tests, and never use cheats there. A bot can be in either world, so check `world` in its status first.
- `TODO.md` holds open work, dated. Remove finished items and append new ones.
