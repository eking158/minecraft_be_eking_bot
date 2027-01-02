// core/commands: moved out of bot.js's start() (docs/statemachine-plan.md, file split; tools/split-task.js).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const { randomUUID } = require('crypto')
const { onoff } = require('../korean')

module.exports = function install (bot) {
  // ---- commands (from game chat or the terminal) ----
  // `from` is the player who typed it ('' from the terminal), `reply` sends the answer back.
  // a saved place for chat: '12.0, 64.0, -3.0 (지옥, 지옥문)'
  const placeText = p => { const tags = [bot.placeDim(p) !== 'overworld' && bot.DIM_KO[bot.placeDim(p)], p.portal && '지옥문'].filter(Boolean); return `${bot.fmt(p)}${tags.length ? ` (${tags.join(', ')})` : ''}` }
  // 'nether' / '지옥' … → the dimension, else null
  const dimWord = w => { const a = String(w || '').toLowerCase(); return /^(nether|지옥|네더)$/.test(a) ? 'nether' : /^(overworld|over|오버월드|지상)$/.test(a) ? 'overworld' : /^(end|the_end|엔드)$/.test(a) ? 'end' : null }
  function handleCommand (from, line, reply) {
    const [cmd, ...args] = line.split(/\s+/)
    const arg = args.join(' ')
    const who = arg || from
    const needName = () => { reply('이름을 같이 적어주세요 (터미널에서는 누가 말했는지 몰라요)'); return null }

    switch ((cmd || '').toLowerCase()) {
      case 'help':
        reply(`이동: ${bot.PREFIX}follow [이름], ${bot.PREFIX}goto <x> [y] <z>, ${bot.PREFIX}tp [이름|장소|x y z], ${bot.PREFIX}stop, ${bot.PREFIX}stay [장소], ${bot.PREFIX}unstay, ${bot.PREFIX}suicide (스스로 죽어서 리스폰)`)
        reply(`장소: ${bot.PREFIX}save <이름> [x y z], ${bot.PREFIX}places [지상|지옥|엔드] (차원별), ${bot.PREFIX}place <이름>, ${bot.PREFIX}go <이름>, ${bot.PREFIX}tp <이름>, ${bot.PREFIX}rename <옛 이름> <새 이름>, ${bot.PREFIX}delplace <이름>`)
        reply(`경로/탐험: ${bot.PREFIX}route <장소|x y z>, <...> [loop], ${bot.PREFIX}explore [반경] (기본: 거리 제한 없음), ${bot.PREFIX}explore status`)
        reply(`지옥: ${bot.PREFIX}portal [nether|overworld|<저장한 지옥문>] (지옥문으로 넘어가기), ${bot.PREFIX}portal save <이름> [x y z] / list / del <이름> (지옥문 저장), ${bot.PREFIX}road <x1> <y> <z1> <x2> <z2> [over] (지옥 도로 파기), ${bot.PREFIX}road stop|status|cancel, ${bot.PREFIX}road chest <상자...>`)
        reply(`광물 모으기: ${bot.PREFIX}mine <잔해|다이아> <개수> <직진 칸수> [왼쪽|오른쪽] [동|서|남|북] [x z] [높이 <n>] (굴을 ㄹ자로 파며 지옥에서 고대의 잔해, 지상에서 다이아몬드 모으기), ${bot.PREFIX}mine stop|status|cancel, ${bot.PREFIX}mine chest <상자...>`)
        reply(`파기: ${bot.PREFIX}dig <x1> <y1> <z1> <x2> <y2> <z2> [버리기|보관] [지상|지옥|엔드] (두 점 사이의 모든 블록 파기), ${bot.PREFIX}dig stop|status|cancel, ${bot.PREFIX}dig chest <보급 상자...>, ${bot.PREFIX}dig to <보관 상자...>`)
        reply(`채우기: ${bot.PREFIX}fill <x1> <y1> <z1> <x2> <y2> <z2> <블록> [버리기|보관] [지상|지옥|엔드] (두 점 사이를 그 블록으로 채우기), ${bot.PREFIX}replace <x1> <y1> <z1> <x2> <y2> <z2> <원래 블록> <새 블록> [버리기|보관] [지상|지옥|엔드] (두 점 사이의 한 블록만 다른 블록으로 바꾸기), ${bot.PREFIX}fill stop|status|cancel, ${bot.PREFIX}fill chest <보급 상자...>, ${bot.PREFIX}fill to <보관 상자...>`)
        reply(`벌목: ${bot.PREFIX}chop <x1> <y1> <z1> <x2> <y2> <z2> [지상|지옥|엔드] (두 점 사이의 나무 원목을 모두 캐서 상자에 넣기, 도끼 필요), ${bot.PREFIX}chop stop|status|cancel, ${bot.PREFIX}chop chest <보급 상자...>, ${bot.PREFIX}chop to <보관 상자...>`)
        reply(`농사: ${bot.PREFIX}field [start | end <이름> | add <이름> <x1> <y1> <z1> <x2> <y2> <z2> | rename <옛 이름> <새 이름> | del <이름>] (농경지 저장·목록), ${bot.PREFIX}farm <농경지> <밀|당근|감자|비트> <상자> (다 자란 칸을 수확하고 다시 심고 남은 것은 상자에 넣기), ${bot.PREFIX}farm stop|status`)
        reply(`곡괭이 수선: ${bot.PREFIX}mend (보급 상자의 닳은 수선 곡괭이를 경험치 농장에서 고치기), ${bot.PREFIX}mend here [x y z] (농장에서 때릴 자리 정하기)`)
        reply(`이동 설정: ${bot.PREFIX}move [time <초|off> | sprint/swim/avoid/boat on/off]`)
        reply(`타기: ${bot.PREFIX}ride [보트|마인카트|말|당나귀|노새|돼지|낙타|라마|스트라이더|...] (근처에 보이는 것에 타기, 기본 보트), ${bot.PREFIX}ride leave (내리기), 보트 조종은 ${bot.PREFIX}boat`)
        reply(`상태: ${bot.PREFIX}status (한눈에 보기), ${bot.PREFIX}health (체력·배고픔·공기), ${bot.PREFIX}air (공기방울)`)
        reply(`블록: ${bot.PREFIX}block [x y z], ${bot.PREFIX}find <블록> [반경], ${bot.PREFIX}world, ${bot.PREFIX}biome [이름|all|alert on/off], ${bot.PREFIX}sleep [반경], ${bot.PREFIX}wake, ${bot.PREFIX}fish [stop|status] (자동 낚시)`)
        reply(`정보: ${bot.PREFIX}pos, ${bot.PREFIX}where <이름>, ${bot.PREFIX}players, ${bot.PREFIX}time, ${bot.PREFIX}health, ${bot.PREFIX}inv [all|log], ${bot.PREFIX}remind <10m> <내용>, ${bot.PREFIX}reminders, ${bot.PREFIX}every <1h> <명령> (예약, off <번호|all>), ${bot.PREFIX}plan [run|show|del|stop] (웹에서 만든 블록 계획)`)
        reply(`먹기: ${bot.PREFIX}eat (지금 먹기), ${bot.PREFIX}autoeat [on|off|<배고픔 기준>] / 버리기: ${bot.PREFIX}drop <아이템> [개수|all], ${bot.PREFIX}drop slot <칸> [개수]`)
        reply(`방어구: ${bot.PREFIX}armor (입은 것 보기), ${bot.PREFIX}armor on|off (더 좋은 방어구를 받으면 알아서 입기, 기본 켜짐)`)
        reply(`상자: ${bot.PREFIX}chest (목록), ${bot.PREFIX}chest add <이름> [x y z], ${bot.PREFIX}chest put <이름> <아이템...>, ${bot.PREFIX}chest take <이름> <아이템> <개수>, ${bot.PREFIX}chest go <이름> (가서 넣고 빼기), del/unput/untake/show`)
        reply(`죽었을 때: ${bot.PREFIX}recover (상태·귀한 아이템 목록), ${bot.PREFIX}recover on|off, ${bot.PREFIX}recover add|remove <이름>, ${bot.PREFIX}recover reset`)
        reply(`전투: ${bot.PREFIX}combat (상태), ${bot.PREFIX}combat on|off (다이아몬드 이상 검·도끼나 활로 적대적인 몹 사냥), ${bot.PREFIX}combat style melee|ranged (근접/원거리 선호), ${bot.PREFIX}combat shield on|off (방패), ${bot.PREFIX}combat hunt on|off (돌 검 이상으로 야생 동물 사냥해서 음식 모으기, 기본 켜짐)`)
        reply(`모을 몹 알림: ${bot.PREFIX}watch <몹 이름> [반경] (예: 샴 고양이 48 → 보이면 게임 채팅과 디스코드 @everyone 으로 한 번 알림), ${bot.PREFIX}watch (목록), ${bot.PREFIX}watch remove <몹 이름>, ${bot.PREFIX}watch clear, ${bot.PREFIX}watch again`)
        reply(`지옥 도로 블록 (지도에 노란색): ${bot.PREFIX}roadblocks (목록), ${bot.PREFIX}roadblocks add 흑암, 석재 벽돌, ${bot.PREFIX}roadblocks del 이름, ${bot.PREFIX}roadblocks reset (조약돌·심층암 조약돌·심층암)`)
        reply(`알림 설정: ${bot.PREFIX}mobs [add|remove <몹>|all|none], ${bot.PREFIX}range [블록], ${bot.PREFIX}weather [thunder|rain on|off], ${bot.PREFIX}chat [quiet|all] (게임 채팅엔 필요한 것만 / 전부)`)
        if (bot.multiBotHelp()) reply(bot.multiBotHelp())
        break

      // ----- info -----
      case 'status': case '상태': {
        const me = bot.state.me
        const doing = bot.idleText(bot.brain.describe())
        const others = [...bot.state.online.values()].filter(n => n !== bot.myName())
        reply(`${bot.shared.host ? bot.shared.host + ' 님 월드' : '월드'} / 위치 ${me.pos ? bot.fmt(bot.toFeet(me.pos)) : '?'}${bot.biomeOf(me.pos) ? ` (${bot.biomeOf(me.pos).ko})` : ''} / 체력 ${me.health == null ? '?' : Math.round(me.health)}/${Math.round(me.maxHealth)}, 배고픔 ${me.hunger == null ? '?' : Math.round(me.hunger)}/20, 공기 ${bot.airText()} / ${doing} / 접속자: ${others.join(', ') || '없음'}`)
        break
      }
      case 'pos':
        reply(bot.state.me.pos ? `봇 위치: ${bot.fmt(bot.toFeet(bot.state.me.pos))}` : '아직 위치를 몰라요')
        break
      case 'where': {
        if (!who) return needName()
        const target = bot.findPlayer(who)
        reply(target ? `${target.name}: ${bot.fmt(bot.toFeet(target.pos))} (봇과 ${bot.dist3d(target.pos, bot.state.me.pos).toFixed(0)}블록)` : `${who} 님이 근처에 안 보여요 (너무 멀면 위치를 못 받아요)`)
        break
      }
      case 'players': {
        const near = [...bot.state.entities.values()].map(e => `${e.name}(${bot.dist3d(e.pos, bot.state.me.pos).toFixed(0)}m)`)
        const all = [...bot.state.online.values()].filter(n => n !== bot.myName())
        reply(`접속 중: ${all.join(', ') || '없음'} / 근처: ${near.join(', ') || '없음'}`)
        break
      }
      case 'time': {
        if (bot.state.time == null) { reply('아직 시간 정보를 못 받았어요'); break }
        reply(`${bot.gameDay(bot.state.time)}일째 ${bot.gameClock(bot.state.time)} (${bot.isNight(bot.state.time) ? '밤' : '낮'}, ${bot.weatherName(bot.state.weather)}) / 현실 ${new Date().toLocaleTimeString('ko-KR')}`)
        break
      }
      case 'health': {
        const hp = bot.state.me.health == null ? '?' : `${Math.round(bot.state.me.health)}/${Math.round(bot.state.me.maxHealth)}`
        const food = bot.state.me.hunger == null ? '?' : `${Math.round(bot.state.me.hunger)}/20`
        reply(`봇 체력 ${hp}, 배고픔 ${food}, 공기 ${bot.airText()}`)
        break
      }
      case 'air': case '공기':
        reply(`봇 공기방울 ${bot.airText()}`)
        break
      // !drop <아이템> [개수|all]   /   !drop slot <칸 번호 1-36> [개수|all]
      case 'drop': {
        if (bot.state.dead) { reply('죽어 있어서 못 버려요'); break }
        if (!bot.state.inventory.length) { reply('인벤토리 정보를 아직 못 받았어요'); break }
        let r
        if ((args[0] || '').toLowerCase() === 'slot' || args[0] === '칸') {
          const n = Number(args[1])
          const it = bot.state.inventory[n - 1]
          if (!Number.isInteger(n) || n < 1 || n > 36 || !it) { reply(`${args[1] ?? '?'}번 칸이 비어 있거나 없는 칸이에요`); break }
          const c = args[2] === undefined || /^(all|전부|모두)$/i.test(args[2]) ? it.count : Math.min(it.count, Number(args[2]))
          if (!Number.isInteger(c) || c < 1) { reply('개수는 1 이상의 숫자나 all 로 적어주세요'); break }
          r = { plan: [{ slot: n - 1, count: c }], label: bot.itemLabel(it.name), count: c }
        } else {
          const last = args.at(-1)
          const hasCount = args.length > 1 && (/^\d+$/.test(last) || /^(all|전부|모두)$/i.test(last))
          r = bot.planDrop((hasCount ? args.slice(0, -1) : args).join(' '), hasCount ? last : undefined)
        }
        if (r.error) { reply(r.error); break }
        bot.faceSpeaker(from)
        bot.dropSlots(r.plan, r.label, reply)
        break
      }
      case 'eat':
        bot.startEat('manual', reply)
        break
      // !chest                                  → list
      // !chest add <이름> [x y z]               → save a chest (no coordinates: the nearest chest the bot can see)
      // !chest del <이름>                        → forget it
      // !chest put <이름> <아이템> [아이템...]   → also put these in;   !chest unput <이름> <아이템>
      // !chest take <이름> <아이템> <개수>       → take out up to that many; !chest untake <이름> <아이템>
      // !chest show <이름> / !chest go <이름>    → see the rules / go and do it now
      case 'chest': case '상자': {
        const [sub = '', nm = '', ...rest] = args
        const fmtChest = (n, c) => `${n} (${c.x}, ${c.y}, ${c.z}) 넣기: ${c.put.length ? c.put.join(', ') : '없음'} / 빼기: ${Object.keys(c.take).length ? Object.entries(c.take).map(([k, v]) => `${k} ${v}개`).join(', ') : '없음'}`
        try {
          switch (sub.toLowerCase()) {
            case '': case 'list': case '목록': {
              const names = Object.keys(bot.data.chests)
              if (!names.length) { reply(`정해진 상자가 없어요. ${bot.PREFIX}chest add <이름> [x y z] 로 정해요 (좌표 없으면 봇 근처 상자)`); break }
              for (const n of names.slice(0, 10)) reply(fmtChest(n, bot.data.chests[n]))
              if (!sub) reply(`${bot.PREFIX}chest add|del|put|unput|take|untake|show|go <이름> ...`)
              break
            }
            case 'add': case 'save': case '추가': {
              if (!nm) { reply(`사용법: ${bot.PREFIX}chest add <이름> [x y z]`); break }
              let pos
              if (rest.length >= 3 && rest.slice(0, 3).every(v => Number.isFinite(Number(v)))) pos = { x: Number(rest[0]), y: Number(rest[1]), z: Number(rest[2]) }
              else {
                const b = bot.state.me.pos && bot.nearestChest(6)
                if (!b) { reply('봇 근처(6블록 안)에 보이는 상자가 없어요. 좌표를 같이 적어주세요'); break }
                pos = b
              }
              const r = bot.chests.save(nm, { ...pos, dim: bot.state.world.dimension }, from || '터미널')
              reply(`'${r.name}' 상자를 ${r.overwritten ? '옮겼어요' : '정했어요'}: (${r.chest.x}, ${r.chest.y}, ${r.chest.z})`)
              break
            }
            case 'del': case 'remove': case '삭제': reply(`'${bot.chests.remove(nm, from || '터미널')}' 상자를 지웠어요`); break
            case 'put': case '넣기': case 'unput': {
              const real = bot.findChestName(nm); if (!real) throw new Error(`'${nm}' 상자가 없어요`)
              const items = rest.join(' ').split(/[,\s]+/).map(bot.cleanItemKey).filter(Boolean)
              if (!items.length) throw new Error(`사용법: ${bot.PREFIX}chest ${sub} <이름> <아이템> [아이템...]`)
              const cur = bot.data.chests[real].put
              const put = sub.toLowerCase() === 'unput' ? cur.filter(x => !items.includes(x)) : [...cur, ...items]
              reply(fmtChest(real, bot.chests.rules(real, { put }, from || '터미널').chest))
              break
            }
            case 'take': case '빼기': case 'untake': {
              const real = bot.findChestName(nm); if (!real) throw new Error(`'${nm}' 상자가 없어요`)
              const take = { ...bot.data.chests[real].take }
              if (sub.toLowerCase() === 'untake') { for (const k of rest.map(bot.cleanItemKey)) delete take[k] } else {
                const n = Number(rest.at(-1)); const item = bot.cleanItemKey(rest.slice(0, -1).join('_'))
                if (!item || !Number.isFinite(n)) throw new Error(`사용법: ${bot.PREFIX}chest take <이름> <아이템> <개수>`)
                take[item] = n
              }
              reply(fmtChest(real, bot.chests.rules(real, { take }, from || '터미널').chest))
              break
            }
            case 'show': case '보기': { const real = bot.findChestName(nm); if (!real) throw new Error(`'${nm}' 상자가 없어요`); reply(fmtChest(real, bot.data.chests[real])); break }
            case 'go': case 'run': case '정리': bot.startChest(nm, reply); break
            default: reply(`사용법: ${bot.PREFIX}chest [list|add|del|put|unput|take|untake|show|go] <이름> ...`)
          }
        } catch (err) { reply(err.message) }
        break
      }
      case 'recover': { // !recover [on|off|list|add <이름>|remove <이름>|reset]
        const R = bot.data.settings.recover
        const a = (args[0] || '').toLowerCase(); const term = args.slice(1).join('').trim().toLowerCase()
        const key = t => bot.RECOVER_ALIAS[t.replace(/\s+/g, '')] || t.replace(/^minecraft:/, '').replace(/\s+/g, '_')
        if (['on', '켬', '켜기'].includes(a)) { R.enabled = true; bot.saveData(); reply('죽으면 귀한 아이템을 찾으러 죽은 자리로 먼저 갈게요') } else if (['off', '끔', '끄기'].includes(a)) { R.enabled = false; bot.saveData(); reply('죽어도 아이템을 찾으러 가지 않을게요') } else if (['add', '추가'].includes(a)) {
          if (!term) { reply(`사용법: ${bot.PREFIX}recover add <아이템 이름이나 그 일부> (예: diamond, 다이아, golden_apple, 인챈트)`); break }
          const k = key(term)
          if (R.items.includes(k)) reply(`'${k}'은(는) 이미 목록에 있어요`); else { R.items.push(k); bot.saveData(); reply(`귀한 아이템 목록에 '${k}' 추가했어요 (이름에 ${k === '인챈트' ? '상관없이 인챈트된 것' : `'${k}'가 들어간 아이템`})`) }
        } else if (['remove', 'del', '삭제', '빼기'].includes(a)) {
          const k = key(term)
          if (!R.items.includes(k)) reply(`'${k}'은(는) 목록에 없어요. 지금 목록: ${R.items.join(', ')}`); else { R.items = R.items.filter(x => x !== k); bot.saveData(); reply(`목록에서 '${k}' 뺐어요`) }
        } else if (['reset', '초기화'].includes(a)) { R.items = [...bot.RECOVER_DEFAULT]; bot.saveData(); reply(`귀한 아이템 목록을 기본으로 되돌렸어요: ${R.items.join(', ')}`) } else {
          const now = bot.state.recover
          reply(`죽은 자리로 아이템 찾으러 가기: ${R.enabled === false ? '꺼짐' : '켜짐'} / 귀한 아이템: ${R.items.join(', ')}${now ? ` / 지금 찾으러 가는 중: ${bot.lootText(now.items)}` : ''}`)
          if (!a) reply(`${bot.PREFIX}recover on|off, ${bot.PREFIX}recover add <이름>, ${bot.PREFIX}recover remove <이름>, ${bot.PREFIX}recover reset`)
        }
        break
      }
      case 'combat': { // !combat: status; !combat on|off; !combat hunt on|off (hunting animals for food)
        const a = (args[0] || '').toLowerCase(); const b = (args[1] || '').toLowerCase()
        const c = bot.data.settings.combat
        const on = x => ['on', '켬', '켜기'].includes(x); const off = x => ['off', '끔', '끄기'].includes(x)
        if (a === 'style' || a === '스타일') {
          const st = /^(ranged|원거리|활|bow)$/.test(b) ? 'ranged' : /^(melee|근접|칼|sword)$/.test(b) ? 'melee' : null
          if (!st) { reply(`사용법: ${bot.PREFIX}combat style melee|ranged (근접/원거리) · 지금: ${c.style === 'ranged' ? '원거리' : '근접'}`); break }
          c.style = st; bot.saveData(); reply(st === 'ranged' ? '원거리를 선호할게요: 활과 화살이 있으면 떨어져서 쏘고, 바짝 붙으면 검으로 싸워요' : '근접을 선호할게요: 검·도끼로 싸우고, 근접 무기가 없을 때만 활을 써요'); break
        }
        if ((a === 'shield' || a === '방패') && (b === 'hit' || b === '공격')) { // !combat shield hit on|off: keep it up while hitting
          const v = (args[2] || '').toLowerCase()
          if (!on(v) && !off(v)) { reply(`사용법: ${bot.PREFIX}combat shield hit on|off · 지금: ${c.shieldHit !== false ? '켜짐' : '꺼짐'}`); break }
          c.shieldHit = on(v); bot.saveData(); reply(c.shieldHit ? '때리는 동안에도 방패를 들고 있을게요' : '때릴 땐 방패를 내릴게요'); break
        }
        if (a === 'shield' || a === '방패') {
          if (!on(b) && !off(b)) { reply(`사용법: ${bot.PREFIX}combat shield on|off · 지금: ${c.shield === false ? '꺼짐' : '켜짐'}`); break }
          c.shield = on(b); bot.saveData(); if (!c.shield) bot.state.shieldUp = false
          reply(c.shield ? '방패가 있으면 왼손에 들고, 몹이 가까이 오면 막을게요' : '방패를 쓰지 않을게요'); break
        }
        if (a === 'wither' || a === '위더') { // !combat wither chest …: its supply chests
          if (/^(chest|상자|보급)$/.test(b)) { // !combat wither chest <이름>|none: where we fetch apples, milk and arrows in the fight
            const nm = args.slice(2).join(' ')
            const list = () => bot.jobChests('wither'); const now = () => list().join(', ') || '없음'; const set = names => bot.setJobChests('wither', names, from || '터미널')
            if (/^(none|없음)$/i.test(nm)) { set([]); reply('위더 보급 상자를 모두 지웠어요'); break }
            const del = /^(?:del|remove|삭제|빼기)\s+(.+)$/i.exec(nm)
            if (del) { const real = bot.findChestName(del[1]); if (!list().includes(real)) { reply(`'${del[1]}' 상자는 위더 보급 상자가 아니에요`); break } set(list().filter(n => n !== real)); reply(`'${real}' 상자를 위더 보급 상자에서 뺐어요 · 지금: ${now()}`); break }
            const real = nm && bot.findChestName(nm)
            if (!real) { reply(nm ? `'${nm}' 상자가 없어요 (${bot.PREFIX}chest list)` : `사용법: ${bot.PREFIX}combat wither chest <상자 이름> (추가) | del <상자 이름> | none · 지금: ${now()}`); break }
            set([...new Set([...list(), real])])
            const take = Object.entries(bot.data.chests[real].take)
            reply(`위더와 싸우다 황금 사과나 화살이 떨어지면 '${real}' 상자에서 챙겨 올게요 (${take.length ? take.map(([k, v]) => `${k} ${v}개`).join(', ') : `기본: 황금 사과·우유·화살·음식·검·방어구·방패. 바꾸기: ${bot.PREFIX}chest take ${real} <아이템> <개수>`}). 위더가 못 알아채게 싸울 곳에서 80~120블록 떨어진 상자가 좋아요${list().length > 1 ? ` · 지금: ${now()} (가까운 상자부터 가고, 모자라면 다음 상자로 가요)` : ''}`); break
          }
          if (/^(check|ready|준비|확인)$/i.test(b || 'check')) { // !combat wither [check]: fit to fight one, here and now?
            const L = bot.witherReady(); const bad = L.filter(x => !x.ok)
            reply(`위더와 싸울 준비: ${bad.length ? `${bad.length}가지가 모자라요 — ${bad.map(x => `✗ ${x.text}`).join(' / ')}` : '다 됐어요'} · ✓ ${L.filter(x => x.ok).map(x => x.text).join(', ') || '없음'}`); break
          }
          reply(`위더와는 트인 곳에서 싸워요 (거리를 두고 활, 절반 아래는 검). 준비 확인: ${bot.PREFIX}combat wither check · 보급 상자: ${bot.PREFIX}combat wither chest <상자 이름> | del <상자 이름> | none · 지금: ${bot.jobChests('wither').join(', ') || '없음'}`); break
        }
        if (a === 'range' || a === '범위') { // !combat range <blocks>: only mobs this close are dealt with
          const n = Number(b)
          if (!b || !Number.isFinite(n) || n < 1 || n > 8) { reply(`사용법: ${bot.PREFIX}combat range <1~8> · 지금: ${bot.guardRange()}블록 안으로 온 몹만 상대해요 (쫓아가지 않아요)`); break }
          c.range = Math.round(n * 2) / 2; bot.saveData(); reply(`${c.range}블록 안으로 온 적대적인 몹만 상대할게요 (쫓아가지 않아요. 쫓아가서 잡을 땐 ${bot.PREFIX}hunt)`); break
        }
        if (a === 'hunt' && Number.isFinite(Number(b)) && b !== '') {
          const n = Math.round(Number(b)); if (n < 0 || n > 256) { reply('음식 개수는 0~256 사이로 적어주세요'); break }
          c.huntBelow = n; c.hunt = true; bot.saveData(); reply(`음식이 ${n}개 이하일 때만 야생 동물을 사냥할게요`); break
        }
        if (a === 'hunt' && (on(b) || off(b))) { c.hunt = on(b); bot.saveData(); reply(c.hunt ? '돌 검 이상이 있으면 야생 동물을 사냥해서 먹을 걸 모을게요' : '동물 사냥을 하지 않을게요'); break }
        if (on(a)) {
          c.enabled = true; bot.saveData(); bot.state.roam = null; bot.state.combatAskAt = 0
          const w = bot.bestWeapon()
          const withBow = bot.hasBow()
          const arms = [w && w.tier >= 4 ? bot.itemLabel(w.it.name) : null, withBow ? `활(화살 ${bot.arrowCount()}개)` : null].filter(Boolean)
          reply(arms.length ? `전투 모드 켰어요 (${c.style === 'ranged' ? '원거리' : '근접'} 선호). ${bot.withRo(arms.join(', '))} ${bot.guardRange()}블록 안으로 온 적대적인 몹을 잡을게요 (쫓아가지 않아요. 쫓아가서 잡을 땐 ${bot.PREFIX}hunt)` : '전투 모드 켰어요. 다이아몬드 이상 검·도끼나 활과 화살이 있어야 싸울 수 있어요. 봇 근처에 던져 주세요')
          break
        }
        if (off(a)) {
          c.enabled = false; bot.saveData(); bot.state.roam = null
          if (bot.state.hunt?.kind === 'combat') { bot.state.hunt = null; if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null } }
          reply('전투 모드 껐어요'); break
        }
        const w = bot.bestWeapon(); const sw = bot.bestWeapon(['sword'])
        const h = bot.state.hunt && bot.state.mobs.get(bot.state.hunt.id)
        reply(`전투 모드 ${c.enabled ? '켜짐' : '꺼짐'} (${c.style === 'ranged' ? '원거리' : '근접'} 선호) / 무기: ${w ? `${bot.itemLabel(w.it.name)}${w.tier >= 4 ? '' : ' (근접 전투엔 다이아몬드 이상 필요)'}` : '없음'} / 활: ${bot.bowSlot() >= 0 ? `있음, 화살 ${bot.arrowCount()}개` : '없음'} / 방패: ${bot.hasShieldOff() ? '왼손에 듦' : bot.state.inventory.some(it => it?.name === 'shield') ? '있음' : '없음'}${c.shield === false ? ' (안 씀)' : ''} / 동물 사냥 ${c.hunt === false ? '꺼짐' : `켜짐 (음식 ${c.huntBelow ?? 8}개 이하일 때, ${sw && sw.tier >= 2 ? `${bot.itemLabel(sw.it.name)}, 지금 음식 ${bot.foodCount()}개` : '돌 검 이상 필요'})`}${h ? ` / 지금 상대: ${bot.mobLabel(bot.shortName(h.type))}` : ''}`)
        break
      }
      case 'hunt': case '사냥': { // !hunt [radius]: stop what we're doing, go after hostile mobs round here; !hunt range <n>
        const a = (args[0] || '').toLowerCase()
        if (a === 'range' || a === '범위') {
          const n = Number(args[1])
          if (!args[1] || !Number.isFinite(n) || n < 4 || n > 128) { reply(`사용법: ${bot.PREFIX}hunt range <4~128> · 지금: ${bot.huntRadius()}블록`); break }
          bot.data.settings.combat.huntRadius = Math.round(n); bot.saveData(); reply(`${bot.PREFIX}hunt 는 명령을 받은 자리에서 ${Math.round(n)}블록 안의 몹을 사냥해요`); break
        }
        if (a === 'status' || a === '상태') { reply(bot.state.huntOrder ? bot.huntOrderText() : `사냥하고 있지 않아요 (${bot.PREFIX}hunt 로 시작, 반경 ${bot.huntRadius()}블록)`); break }
        if (a && !Number.isFinite(Number(a))) { reply(`사용법: ${bot.PREFIX}hunt [반경] / ${bot.PREFIX}hunt range <블록> / ${bot.PREFIX}hunt status / 멈추기 ${bot.PREFIX}stop`); break }
        const r = a ? Math.round(Number(a)) : bot.huntRadius()
        if (r < 4 || r > 128) { reply('반경은 4~128블록 사이로 적어주세요'); break }
        if (!bot.state.me.pos) { reply('아직 봇 위치를 몰라요'); break }
        bot.startHuntOrder(r, reply)
        break
      }
      case 'road': case '도로': case '지옥도로': { // !road x1 y z1 x2 z2 [over] | stop | status | cancel | chest <names>
        const words = arg ? arg.split(/\s+/) : []
        const sub = (words[0] || '').toLowerCase()
        if (!sub) {
          if (!bot.data.road || !bot.roadHere() || bot.data.road.finishedAt) { reply(`사용법: ${bot.PREFIX}road <x1> <y> <z1> <x2> <z2> [over] / ${bot.PREFIX}road stop|status|cancel / ${bot.PREFIX}road chest <상자 이름...>`); break }
          bot.cancelTasks(); bot.pauseWork(); bot.data.road.active = true; bot.saveData()
          reply(`지옥 도로를 이어서 팔게요 (${bot.data.road.done}/${bot.data.road.len}블록)`)
          break
        }
        if (['stop', '멈춰', '정지', 'pause'].includes(sub)) { if (!bot.data.road?.active) { reply('하고 있는 지옥 도로 작업이 없어요'); break } bot.stopRoad(true); reply(`지옥 도로 작업을 멈췄어요 (${bot.data.road.done}/${bot.data.road.len}블록). ${bot.PREFIX}road 로 이어서 해요`); break }
        if (['status', '상태'].includes(sub)) { reply(bot.roadStatus()); break }
        if (sub === 'debug') { // what the road loop is waiting on (to find out why it stands still)
          const R = bot.state.road; const now = Date.now()
          reply(`runtime ${R ? 'O' : 'X'} / busy ${R?.busy ? `${R.why} ${Math.round((now - R.busySince) / 1000)}초` : '-'} / 멈춘 지 ${R?.lastMoveAt ? Math.round((now - R.lastMoveAt) / 1000) + '초' : '-'} / wait ${R?.waitUntil > now ? Math.round((R.waitUntil - now) / 1000) + '초 ' + (R.waitWhy || '') : '-'} / retreat ${R?.retreat ? 'O' : '-'} / goto ${bot.gotoTarget ? 'O' : '-'} stepIn ${bot.state.stepIn ? 'O' : '-'} dig ${bot.state.dig ? bot.state.dig.phase : '-'} place ${bot.state.place ? bot.state.place.phase : '-'} hunt ${bot.state.hunt ? 'O' : '-'} eat ${bot.state.eat ? 'O' : '-'} weaponMove ${bot.state.weaponMove ? 'O' : '-'} chest ${bot.state.chestTask ? bot.state.chestTask.phase : '-'} recover ${bot.state.recover ? 'O' : '-'} deathLoot ${bot.state.deathLoot ? 'O' : '-'} dimChange ${bot.state.dimChange ? 'O' : '-'}`)
          break
        }
        if (['cancel', '취소', '삭제'].includes(sub)) { if (bot.state.road && bot.data.road?.active) bot.stopRoad(true); bot.data.road = null; bot.saveData(); reply('지옥 도로 작업을 지웠어요'); break }
        if (['chest', '상자'].includes(sub)) {
          const list = words.slice(1).join(' ').split(/\s*,\s*|\s+/).filter(Boolean)
          if (!list.length) { reply(`지옥 도로 보급 상자: ${bot.jobChests('road').join(', ') || '없음'} (바꾸기: ${bot.PREFIX}road chest <상자 이름> [이름...], 지우기: ${bot.PREFIX}road chest none)`); break }
          if (/^(none|없음)$/i.test(list[0])) { bot.setJobChests('road', [], from || '터미널'); reply('지옥 도로 보급 상자를 지웠어요'); break }
          const real = list.map(n => bot.findChestName(n))
          const bad = list.filter((n, i) => !real[i])
          if (bad.length) { reply(`없는 상자예요: ${bad.join(', ')} (${bot.PREFIX}chest add <이름> 으로 먼저 정해요)`); break }
          bot.setJobChests('road', real, from || '터미널')
          reply(`지옥 도로 보급 상자: ${bot.jobChests('road').map(n => `${n}(${bot.DIM_KO[bot.data.chests[n].dim || 'overworld']})`).join(', ')}. 조약돌·다이아몬드 곡괭이·음식(·무기·방어구)을 여기서 꺼내 와요`)
          break
        }
        bot.setupRoad(words, reply)
        break
      }
      case 'mine': case '광물': case '채굴': bot.mineCommand(arg, reply); break // tasks/mine.js
      case 'dig': case '파기': case '땅파기': bot.digCommand(arg, reply); break // tasks/area.js
      case 'fill': case '채우기': case '메우기': bot.digCommand(arg, reply, 'fill'); break
      case 'replace': case '교체': case '바꾸기': bot.digCommand(arg, reply, 'replace'); break
      case 'chop': case '벌목': case '나무': bot.digCommand(arg, reply, 'chop'); break
      case 'portal': case '지옥문': case '포탈': { // !portal [nether|overworld]: through the nearest nether portal
        const a = (arg || '').toLowerCase()
        const sub = (args[0] || '').toLowerCase()
        // saved portals: places marked as a portal (shared, on the map, a way to the other dimension for travelDim)
        // !portal save <이름> [x y z] (no coordinates: the portal next to the bot) · !portal list · !portal del <이름>
        if (['save', 'add', '저장'].includes(sub)) {
          const rest = args.slice(1); const tail = rest.slice(-3)
          let name = rest.join(' '); let pos
          if (rest.length >= 4 && tail.every(v => v !== '' && Number.isFinite(Number(v)))) { name = rest.slice(0, -3).join(' '); pos = { x: Math.floor(+tail[0]), y: Math.floor(+tail[1]), z: Math.floor(+tail[2]) } }
          if (!name) { reply(`사용법: ${bot.PREFIX}portal save <이름> [x y z] (좌표를 빼면 봇 근처 지옥문)`); break }
          if (!pos) {
            if (!bot.state.me.pos) { reply('아직 위치를 몰라요'); break }
            pos = bot.nearestPortal(8) // (its bottom cell: where one steps in)
            if (!pos) { reply('봇 근처(8블록 안)에 지옥문이 없어요. 좌표를 같이 적어주세요'); break }
          }
          try {
            const r = bot.places.save(name, { ...pos, dim: bot.state.world.dimension, portal: true }, from || '터미널')
            reply(`'${r.name}' 지옥문을 ${r.overwritten ? '새 위치로 바꿨어요' : '저장했어요'}: ${placeText(r.pos)}. 다른 차원으로 갈 때 이 문도 찾아가요`)
          } catch (err) { reply(err.message) }
          break
        }
        if (['list', '목록'].includes(sub)) {
          const list = Object.entries(bot.data.bookmarks).filter(([, p]) => p.portal)
          reply(list.length ? `저장된 지옥문 ${list.length}개: ${list.map(([n, p]) => `${n}(${bot.DIM_KO[bot.placeDim(p)]} ${Math.round(p.x)}, ${Math.round(p.y)}, ${Math.round(p.z)})`).join(', ')}`.slice(0, 480) : `저장된 지옥문이 없어요. 지옥문 옆에서 ${bot.PREFIX}portal save <이름> 으로 저장해요`)
          break
        }
        if (['del', 'remove', '삭제'].includes(sub)) {
          const n = bot.findPlaceName(args.slice(1).join(' '))
          if (!n || !bot.data.bookmarks[n].portal) { reply(`'${args.slice(1).join(' ')}' 지옥문이 없어요 (${bot.PREFIX}portal list)`); break }
          try { reply(`'${bot.places.remove(n, from || '터미널')}' 지옥문을 지웠어요`) } catch (err) { reply(err.message) }
          break
        }
        // !portal <저장한 지옥문>: walk to it (through another portal first when it's in the other dimension), then through it
        const saved = arg && !dimWord(arg) && bot.findPlaceName(arg)
        if (arg && !dimWord(arg) && !(saved && bot.data.bookmarks[saved].portal)) { reply(`'${arg}' 지옥문이 없어요. 사용법: ${bot.PREFIX}portal [nether|overworld|<저장한 지옥문>] / ${bot.PREFIX}portal save|list|del`); break }
        if (saved) {
          const P = bot.data.bookmarks[saved]; const pd = bot.placeDim(P); const to = bot.otherDim(pd)
          bot.cancelTasks()
          // close to it (its portal is in sight): straight to the portal trip, which walks to a cell in front of it. Walking
          // to the portal cell itself can end anywhere below it (live, 2026-12-22: in the Ancient City room 7 blocks
          // under it, "noway"), so a walk ending within 40 blocks goes on to the trip too; a long way gets 30 minutes
          // like travelDim's walk (the default 2 ran out 158 blocks short on the nether road)
          const near = () => bot.dist3d(bot.toFeet(bot.state.me.pos), P) <= 40
          const go = () => bot.travelDim(to, r2 => reply(r2 === 'ok' ? `'${saved}' 지옥문으로 ${bot.DIM_KO[to]}에 왔어요: ${bot.fmt(bot.toFeet(bot.state.me.pos))}` : `${bot.DIM_KO[to]}에 못 갔어요: ${r2}`))
          const through = () => {
            if (near()) return go()
            bot.startGoto({ x: P.x + 0.5, y: P.y, z: P.z + 0.5 }, {
              silent: true,
              yTol: 3,
              timeoutSec: 1800,
              onDone: r => {
                clearInterval(poll)
                if (r !== 'arrived' && !near()) { reply(`'${saved}' 지옥문까지 못 갔어요 (${r})`); return }
                go()
              }
            })
            const walk = bot.gotoTarget
            const poll = setInterval(() => { // (within 40 blocks on the way: stop and take the trip from there)
              if (bot.gotoTarget !== walk) return clearInterval(poll) // (ended, or another order)
              if (!bot.state.me.pos || bot.state.world.dimension !== pd || !near()) return
              clearInterval(poll); bot.gotoTarget = null; bot.state.nav = null; go()
            }, 1000)
          }
          reply(`'${saved}' 지옥문 (${bot.DIM_KO[pd]} ${P.x}, ${P.y}, ${P.z}) 으로 가서 ${bot.DIM_KO[to]}에 갈게요`)
          if (pd !== bot.state.world.dimension) bot.travelDim(pd, r => { if (r === 'ok') through(); else reply(`${bot.DIM_KO[pd]}에 못 가요: ${r}`) })
          else through()
          break
        }
        const want = dimWord(a) === 'nether' ? 'nether' : dimWord(a) === 'overworld' ? 'overworld' : bot.otherDim(bot.state.dimChange ? bot.state.dimChange.from : bot.state.world.dimension)
        if (!bot.state.dimChange && bot.state.world.dimension === want) { reply(`이미 ${bot.DIM_KO[want]}에 있어요`); break }
        reply(`가까운 지옥문으로 ${bot.DIM_KO[want]}에 갈게요`)
        bot.cancelTasks()
        bot.travelDim(want, r => reply(r === 'ok' ? `${bot.DIM_KO[want]}에 왔어요: ${bot.fmt(bot.toFeet(bot.state.me.pos))}` : `${bot.DIM_KO[want]}에 못 갔어요: ${r}`)) // (no portal close by: walks to one we've used)
        break
      }
      case 'chat': case '채팅': { // !chat: what goes in the game chat; !chat quiet|all
        const a = (args[0] || '').toLowerCase()
        if (['quiet', '조용히', '필요한것만', 'off', '끔'].includes(a)) { bot.data.settings.chat = 'quiet'; bot.saveData(); reply('게임 채팅엔 명령어 답, 아이템 요청, 아침·밤 알림만 쓰고 나머지는 디스코드로 보낼게요'); break }
        if (['all', '전부', 'on', '켬'].includes(a)) { bot.data.settings.chat = 'all'; bot.saveData(); reply('하는 일을 전부 게임 채팅에도 쓸게요'); break }
        reply(`게임 채팅: ${bot.data.settings.chat === 'all' ? '전부' : '필요한 것만 (명령어 답·아이템 요청·아침/밤 알림, 나머지는 디스코드)'} / 바꾸기: ${bot.PREFIX}chat quiet|all`)
        break
      }
      case 'armor': { // !armor: what we wear and how good it is; !armor on|off: put on better armor by ourselves
        const a = (args[0] || '').toLowerCase()
        if (['on', '켬', '켜기'].includes(a)) { bot.data.settings.autoArmor = true; bot.saveData(); reply('더 좋은 방어구를 받으면 알아서 입을게요'); setTimeout(bot.checkArmor, 100); break }
        if (['off', '끔', '끄기'].includes(a)) { bot.data.settings.autoArmor = false; bot.saveData(); reply('방어구를 알아서 입지 않을게요'); break }
        const worn = [0, 1, 2, 3].map(i => {
          const it = bot.state.windows?.armor?.[i]; const sc = it && bot.armorScore(it)
          return `${bot.ARMOR_SLOTS[i]}: ${it ? `${bot.itemLabel(it.name)} (${sc?.why || '?'})` : '없음'}`
        })
        reply(`방어구 자동 입기 ${bot.data.settings.autoArmor === false ? '꺼짐' : '켜짐'} / ${worn.join(' / ')}`)
        if (bot.data.settings.autoArmor !== false) bot.checkArmor()
        break
      }
      case 'autoeat': {
        const ae = bot.data.settings.autoEat
        const a = (args[0] || '').toLowerCase()
        try {
          if (!a) {
            const pick = bot.pickFood()
            reply(`자동 먹기: ${ae.enabled ? `켜짐 (배고픔 ${ae.below} 이하일 때)` : '꺼짐'} / 지금 배고픔 ${bot.state.me.hunger ?? '?'}/20 / 먹을 음식: ${pick ? `${pick.food.ko} x${pick.item.count}` : '없음'}`)
          } else if (['on', '켬', '켜기'].includes(a)) {
            bot.updateSettings({ autoEat: { enabled: true } }, from || '터미널'); reply(`자동 먹기를 켰어요 (배고픔 ${ae.below} 이하일 때)`)
          } else if (['off', '끔', '끄기'].includes(a)) {
            bot.updateSettings({ autoEat: { enabled: false } }, from || '터미널'); reply('자동 먹기를 껐어요')
          } else if (Number.isFinite(Number(a))) {
            bot.updateSettings({ autoEat: { below: a, enabled: true } }, from || '터미널'); reply(`배고픔이 ${ae.below} 이하가 되면 먹을게요`)
          } else reply(`사용법: ${bot.PREFIX}autoeat, ${bot.PREFIX}autoeat on|off, ${bot.PREFIX}autoeat <1~19>`)
        } catch (err) { reply(err.message) }
        break
      }
      // !inv: hotbar slot by slot + backpack totals; !inv all: every filled slot; !inv log: recent inventory packets
      case 'inv': {
        const mode = (args[0] || '').toLowerCase()
        const inv = bot.state.inventory
        if (mode === 'log' || mode === '기록') {
          const ev = bot.state.invEvents.slice(-5).map(e => e.text)
          reply(ev.length ? `최근 인벤토리 기록: ${ev.join(' / ')}`.slice(0, 480) : '서버에서 받은 인벤토리 정보가 아직 없어요')
          break
        }
        if (!inv.length) { reply('서버에서 받은 인벤토리 정보가 아직 없어요'); break }
        if (mode === 'all' || mode === '전체') {
          const filled = inv.map((it, i) => it && `${i < 9 ? '단축바' : '가방'}${i < 9 ? i + 1 : i - 8}:${bot.itemLabel(it.name)} x${it.count}`).filter(Boolean)
          reply(filled.length ? filled.join(', ').slice(0, 480) : '인벤토리가 비어 있어요')
          break
        }
        const hotbar = inv.slice(0, 9).map((it, i) => `${i + 1}:${it ? `${bot.itemLabel(it.name)} x${it.count}` : '-'}`).join(' ')
        const totals = new Map()
        for (const it of inv.slice(9)) if (it) totals.set(it.name, (totals.get(it.name) || 0) + it.count)
        const bag = [...totals].map(([n, c]) => `${bot.itemLabel(n)} x${c}`).join(', ')
        const extra = []
        const armor = (bot.state.windows.armor || []).filter(Boolean).map(it => bot.itemLabel(it.name))
        const off = (bot.state.windows.offhand || []).filter(Boolean).map(it => bot.itemLabel(it.name))
        if (armor.length) extra.push(`갑옷: ${armor.join(', ')}`)
        if (off.length) extra.push(`왼손: ${off.join(', ')}`)
        reply(`단축바 ${hotbar} / 가방: ${bag || '비어 있음'}${extra.length ? ' / ' + extra.join(' / ') : ''}`.slice(0, 480))
        break
      }

      // ----- movement -----
      case 'goto': {
        if (args.length && !args.every(a => a !== '' && Number.isFinite(Number(a))) && bot.findPlaceName(arg)) {
          return handleCommand(from, `go ${arg}`, reply) // "!goto <saved place>" works like !go
        }
        const n = args.map(Number)
        if (!(n.length === 2 || n.length === 3) || n.some(v => !Number.isFinite(v))) {
          reply(`사용법: ${bot.PREFIX}goto <x> <z> 또는 ${bot.PREFIX}goto <x> <y> <z>`); break
        }
        bot.startGoto(n.length === 2 ? { x: n[0], z: n[1] } : { x: n[0], y: n[1], z: n[2] })
        reply(`(${args.join(', ')}) 로 걸어갈게요`)
        bot.log('info', `좌표 이동 시작: ${args.join(', ')}`)
        break
      }
      case 'go': {
        const name = bot.findPlaceName(arg)
        if (!name) { reply(`'${arg}' 장소가 없어요. ${bot.PREFIX}places 로 목록을 확인하세요`); break }
        const place = bot.data.bookmarks[name]
        const dim = bot.placeDim(place)
        if (dim !== bot.state.world.dimension || bot.state.dimChange) { // another dimension: through a portal first (like the road's chests)
          bot.cancelTasks()
          reply(`${bot.withI(name)} ${bot.DIM_KO[dim]}에 있어서(${bot.fmt(place)}) 지옥문으로 먼저 넘어갈게요`)
          bot.log('info', `장소로 이동 시작 (${bot.DIM_KO[dim]}): ${name}`)
          bot.travelDim(dim, r => {
            if (r !== 'ok') { reply(`${name}에 못 가요: ${bot.DIM_KO[dim]}에 못 갔어요 (${r})`); return }
            const now = bot.data.bookmarks[bot.findPlaceName(name)] || place
            bot.startGoto(now); reply(`${bot.DIM_KO[dim]}에 왔어요. ${name}(${bot.fmt(now)}) 로 걸어갈게요`)
          }, { near: place })
          break
        }
        bot.startGoto(place)
        reply(`${name}(${bot.fmt(place)}) 로 걸어갈게요`)
        bot.log('info', `장소로 이동 시작: ${name}`)
        break
      }
      case 'tp': {
        // Needs cheats on + operator permission for the bot account
        if (args.length === 3 && args.every(a => /^~?-?\d*\.?\d*$/.test(a) && a !== '')) {
          bot.gotoTarget = null; bot.followTarget = ''; bot.cancelTasks()
          bot.runCommand(`/tp @s ${args.join(' ')}`, reply)
        } else if (bot.findPlaceName(arg)) { // (in another dimension: /execute in <it> run tp)
          bot.teleportTo(bot.data.bookmarks[bot.findPlaceName(arg)], reply)
        } else {
          if (!who) return needName()
          bot.gotoTarget = null; bot.followTarget = ''; bot.cancelTasks()
          bot.runCommand(`/tp @s "${who.replace(/"/g, '')}"`, reply) // player name, may contain spaces
        }
        bot.log('info', `텔레포트 요청: ${arg || from}`)
        break
      }
      case 'follow': {
        if (!who) return needName()
        if (bot.state.sleeping) bot.wake()
        bot.gotoTarget = null; bot.cancelTasks()
        bot.followTarget = who
        const seen = bot.findPlayer(who)
        reply(seen
          ? `${seen.name} 님을 따라갈게요 (${bot.dist3d(seen.pos, bot.state.me.pos).toFixed(0)}블록 떨어져 있어요)`
          : `${who} 님이 봇 근처에 안 보여요. 보이는 거리에 오면 따라갈게요`)
        bot.log('info', `따라가기 시작: ${bot.followTarget}${seen ? '' : ' (지금은 안 보임)'}`)
        bot.state.moveDiag.startedAt = Date.now(); bot.state.moveDiag.startPos = bot.state.me.pos && { ...bot.state.me.pos }; bot.state.moveDiag.startCorr = bot.state.moveDiag.corrections
        break
      }
      // !route 집, 100 64 -20, 광산 [loop]   → walk to each in turn
      case 'route': case '경로': {
        let text = arg; let loop = false
        if (/\s+(loop|반복)$/i.test(text)) { loop = true; text = text.replace(/\s+(loop|반복)$/i, '') }
        if (!text) {
          const r = bot.state.route
          reply(r ? `경로 이동 중: ${r.stops.map((s, i) => (i === r.i ? `[${s.name}]` : s.name)).join(' → ')}${r.loop ? ' (반복)' : ''}` : `사용법: ${bot.PREFIX}route <장소|x y z>, <장소|x y z>, ... [loop]`)
          break
        }
        const stops = bot.parseStops(text)
        if (typeof stops === 'string') { reply(stops); break }
        reply(`경로 이동 시작: ${stops.map(s => s.name).join(' → ')}${loop ? ' (반복, 멈추려면 ' + bot.PREFIX + 'stop)' : ''}`)
        bot.log('info', `경로 이동: ${stops.map(s => s.name).join(' → ')}`)
        bot.startRoute(stops, reply, loop)
        break
      }
      // !explore [반경]   → wander toward places the bot hasn't been (no limit unless a radius is given), !stop ends it
      case 'explore': case '탐험': {
        if (!bot.state.me.pos) { reply('아직 봇 위치를 몰라요'); break }
        if (/^(status|상태)$/.test(arg)) {
          const e = bot.state.explore
          if (e?.dead) { reply(`죽어서 리스폰을 기다리는 중이에요. 리스폰하면 다시 탐험해요 (${e.visited.size}개 청크)`); break }
          reply(e ? `탐험 중: ${e.visited.size}개 청크, ${bot.formatDuration(Date.now() - e.startedAt)} 지났어요, 시작점에서 ${bot.dist2d(bot.toFeet(bot.state.me.pos), e.center).toFixed(0)}블록${e.waiting ? `, 갇혀서 기다리는 중 (${bot.formatDuration(Date.now() - e.waiting.since)}째, ${bot.PREFIX}tp 로 꺼내 주세요)` : ''}${bot.state.escape ? ', 구덩이에서 빠져나가는 중' : ''}${e.backtracking ? ', 길이 막혀서 왔던 길로 되돌아가는 중' : ''}${e.backtracks ? ` (되돌아간 횟수 ${e.backtracks})` : ''}` : '탐험 중이 아니에요')
          break
        }
        const r = arg ? Number(arg) : null
        if (arg && (!Number.isFinite(r) || r < 32)) { reply(`사용법: ${bot.PREFIX}explore (거리 제한 없음) 또는 ${bot.PREFIX}explore <반경 32 이상>, ${bot.PREFIX}explore status, 멈추기 ${bot.PREFIX}stop`); break }
        reply(`탐험 시작! ${r ? `여기서 ${r}블록 안의` : '거리 제한 없이'} 안 가본 곳을 돌아다닐게요. 길이 막히면 왔던 길로 되돌아가서 다른 길을 찾아요 (멈추기: ${bot.PREFIX}stop, 체력이 8 이하가 되면 멈춰요)`)
        bot.log('info', `탐험 시작: ${r ? '반경 ' + r : '거리 제한 없음'}`)
        bot.startExplore(r, reply)
        break
      }
      // !boat [ride|go x z|leave|take]
      case 'ride': case '타기': { // !ride [보트|마인카트|말|...] / !ride leave
        const what = args.join(' ').trim()
        if (/^(leave|내리기|내려|off)$/i.test(what)) { bot.leaveBoat(reply); break }
        bot.startRide(what, reply)
        break
      }
      case 'boat': case '보트': {
        const [sub = '', ...rest] = args
        switch (sub.toLowerCase()) {
          case 'ride': case '타기': case '탑승': bot.startBoatRide(reply); break
          case 'go': case '이동': {
            const n = rest.map(Number)
            if (n.length !== 2 || n.some(v => !Number.isFinite(v))) { reply(`사용법: ${bot.PREFIX}boat go <x> <z>`); break }
            if (!bot.state.boat?.riding) { reply(`먼저 ${bot.PREFIX}boat ride 로 타야 해요`); break }
            bot.state.boat.target = { x: n[0], z: n[1] }; bot.state.boat.reply = reply; bot.state.boat.bestLeft = null
            reply(`(${n[0]}, ${n[1]}) 쪽으로 노를 저을게요 (멈추기: ${bot.PREFIX}boat stop)`)
            break
          }
          case 'stop': case '멈춤': if (bot.state.boat?.riding) { bot.state.boat.target = null; reply('노 젓기를 멈췄어요') } else reply('보트에 안 타 있어요'); break
          case 'leave': case '내리기': bot.leaveBoat(reply); break
          case 'take': case '회수': bot.takeBoat(reply); break
          default: {
            const b = bot.state.boat
            reply(b?.riding ? `보트에 타 있어요: ${bot.fmt(b.pos)}${b.target ? `, (${b.target.x}, ${b.target.z}) 로 가는 중` : ''}` : b ? `보트 ${b.phase === 'place' ? '놓는' : '타는'} 중` : '보트에 안 타 있어요')
            reply(`${bot.PREFIX}boat ride (타기), ${bot.PREFIX}boat go <x> <z>, ${bot.PREFIX}boat stop, ${bot.PREFIX}boat leave (내리기), ${bot.PREFIX}boat take (부숴서 줍기)`)
          }
        }
        break
      }
      // !move                      → movement settings
      // !move time <초|분m|off>    → time limit for !goto / !go
      // !move sprint|swim|avoid on|off
      case 'timeout': return handleCommand(from, `move time ${arg}`, reply)
      case 'move': {
        const [what = '', val = ''] = args.map(a => a.toLowerCase())
        try {
          if (!what) { reply(`${bot.moveSummary()} (바꾸기: ${bot.PREFIX}move time <초|off>, ${bot.PREFIX}move sprint|swim|avoid|boat|escape on/off)`); break }
          if (what === 'time') {
            if (!val) { reply(`이동 제한 시간: ${bot.fmtTimeout(bot.data.settings.move.timeoutSec)}`); break }
            const mm = /^(\d+(?:\.\d+)?)(m|분|s|초)?$/.exec(val)
            const sec = /^(off|끔|없음|0)$/.test(val) ? 0 : mm ? Number(mm[1]) * (/m|분/.test(mm[2] || '') ? 60 : 1) : NaN
            bot.updateSettings({ move: { timeoutSec: sec } }, from || '터미널')
            reply(`이동 제한 시간을 ${bot.fmtTimeout(bot.data.settings.move.timeoutSec)}(으)로 바꿨어요`)
            break
          }
          const key = { sprint: 'sprint', run: 'sprint', 달리기: 'sprint', swim: 'swim', 수영: 'swim', avoid: 'avoidMobs', 회피: 'avoidMobs', boat: 'boat', 보트: 'boat', escape: 'escape', 탈출: 'escape' }[what]
          const v = onoff(val)
          if (!key || v === null) { reply(`사용법: ${bot.PREFIX}move time <초|off>, ${bot.PREFIX}move sprint|swim|avoid|boat|escape on/off`); break }
          bot.updateSettings({ move: { [key]: v } }, from || '터미널')
          reply(bot.moveSummary())
        } catch (err) { reply(err.message) }
        break
      }
      case 'stop':
        bot.followTarget = ''
        bot.gotoTarget = null
        bot.cancelTasks()
        if (bot.state.boatTrip) { // stop a boat crossing: get out where we are
          bot.state.boatTrip = null
          if (bot.state.boat?.riding) bot.client.queue('interact', { action_id: 'leave_vehicle', target_entity_id: BigInt(bot.state.boat.boatId), has_position: false })
          bot.state.boat = null
        } else if (bot.state.boat) { if (bot.state.boat.riding) { bot.state.boat.target = null; bot.state.boat.waypoints = null } else bot.state.boat = null }
        bot.state.sleepTask = null // also cancels walking to a bed
        bot.state.nav = null
        bot.state.dig = null; bot.state.place = null
        bot.stopPlan(`${bot.withI(from || '터미널')} ${bot.PREFIX}stop`)
        reply(bot.stayHere() ? `이동을 멈췄어요 (자리 지키기는 계속돼요. 끄려면 ${bot.PREFIX}unstay)` : '이동을 멈췄어요')
        bot.log('info', '이동 중지')
        break

      // !suicide: explains how it would die; !suicide yes: does it
      case 'trade': case '거래': { // !trade: villager trading (twice a day: the trades of its list, with the professions in it)
        const a = (args[0] || '').toLowerCase(); const t = bot.tradeSettings()
        const chestOk = n => !!bot.findChestName(n)
        const show = () => `주민 거래 ${t.enabled ? '켜짐' : '꺼짐'} · 받은 물건 상자 '${bot.jobChests('tradeTo').join(', ') || '-'}' · 상점 '${t.area}' (반경 ${t.radius}, 높이 ±${t.height}) · 시간 ${t.times.join(', ')} · 거래 ${t.deals.map((D, i) => `${i + 1}) ${bot.dealText(D)} [재료 상자: ${D.from?.join(', ') || '없음'}]`).join(', ') || '없음'}`
        if (a === 'look' || a === '보기') { bot.tradeLook(reply); break }
        if (a === 'villagers' || a === '주민') { bot.listVillagers(reply); break }
        if (a === 'now' || a === '지금') { // !trade now [번호]: every trade of the list, or that one by itself
          const only = args[1] == null ? null : t.deals[Number(args[1]) - 1]
          if (only === undefined) { reply(`${args[1]}번 거래가 없어요 · 지금: ${t.deals.map((x, i) => `${i + 1}) ${bot.dealText(x)}`).join(', ') || '없음'}`); break }
          bot.startTradeRun(reply, { only }); break
        }
        if (a === 'craft' || a === '조합') { const n = Math.max(1, Math.min(64, Number(args[1]) || 1)); bot.craftCommand(n, reply); break }
        if (a === 'to' || a === '에메랄드') { // !trade to <상자> [상자…]: the next one when one is full (a single name may have spaces)
          const whole = args.slice(1).join(' '); const names = chestOk(whole) ? [whole] : args.slice(1); const bad = names.filter(n => !chestOk(n))
          if (!names.length || bad.length) { reply(`${bad.length ? `'${bad.join("', '")}' 상자가 없어요. 상자 앞에서 ${bot.PREFIX}chest add <이름> 으로 먼저 저장해 주세요` : `사용법: ${bot.PREFIX}trade to <상자> [상자…]`}`); break }
          bot.setJobChests('tradeTo', names.map(n => bot.findChestName(n)), from || '터미널'); reply(`받은 물건은 '${bot.jobChests('tradeTo').join("', '")}' 상자에 넣을게요`); break
        }
        if (a === 'area' || a === '상점') {
          const n = args[1] || ''; const r = Number(args[2]); const h = Number(args[3])
          if (!n || !bot.findPlaceName(n)) { reply(`'${n}' 장소가 없어요 (${bot.PREFIX}places). 사용법: ${bot.PREFIX}trade area <장소> [반경] [높이]`); break }
          t.area = bot.findPlaceName(n); if (Number.isFinite(r) && r >= 4 && r <= 96) t.radius = r; if (Number.isFinite(h) && h >= 2 && h <= 128) t.height = h
          bot.saveData(); reply(`'${t.area}' 에서 반경 ${t.radius}블록, 위아래 ${t.height}블록 안의 주민과 거래할게요`); break
        }
        if (a === 'times' || a === '시간') {
          const ts = args.slice(1).map(Number).filter(x => Number.isFinite(x) && x >= 0 && x < 24000)
          if (!ts.length) { reply(`사용법: ${bot.PREFIX}trade times <게임 시간> [게임 시간] (0~23999, 아침 0 · 정오 6000) · 지금: ${t.times.join(', ')}`); break }
          t.times = ts.slice(0, 4).sort((x, y) => x - y); bot.saveData(); reply(`하루 ${t.times.length}번, 게임 시간 ${t.times.join(', ')}에 거래하러 갈게요`); break
        }
        if (a === 'add' || a === '추가') { // !trade add <직업> <줄 것> <받을 것> [개수] (the same trade again: its count changed)
          const profs = Object.entries(bot.PROFS); const word = String(args[1] || '').toLowerCase()
          const prof = profs.find(([k, ko]) => k === word || ko.replace(/ /g, '') === word)?.[0]
          if (args.length < 4 || !prof) { reply(`${args[1] && !prof ? `'${args[1]}' 직업을 몰라요. ` : ''}사용법: ${bot.PREFIX}trade add <직업> <줄 것> <받을 것> [개수|가득] (예: ${bot.PREFIX}trade add 농부 밀 에메랄드 320, 띄어쓰기 없이). 직업: ${profs.map(([, ko]) => ko.replace(/ /g, '')).join(', ')}`); break }
          try {
            const [D] = bot.cleanDeals([{ prof, give: args[2], get: args[3], count: /^(max|가득|최대)$/i.test(args[4]) ? 'max' : args[4] ?? 64 }])
            const at = t.deals.findIndex(x => x.prof === D.prof && x.give === D.give && x.get === D.get)
            if (at < 0 && t.deals.length >= 20) { reply('거래는 20개까지 정할 수 있어요'); break }
            t.deals = at < 0 ? [...t.deals, D] : t.deals.map((x, i) => i === at ? { ...D, from: x.from } : x); bot.saveData()
            reply(`거래 ${at < 0 ? '추가' : '바꿈'}: ${bot.dealText(D)}${at < 0 ? ` (재료 상자는 ${bot.PREFIX}trade from ${t.deals.length} <상자> 로 정해 주세요)` : ''}`)
          } catch (err) { reply(err.message) }
          break
        }
        if (a === 'from' || a === '재료') { // !trade from <번호> [상자…]: the chests this trade's things are in (none: only what it holds)
          const D = t.deals[Number(args[1]) - 1]; const whole = args.slice(2).join(' '); const names = chestOk(whole) ? [whole] : args.slice(2); const bad = names.filter(n => !chestOk(n))
          if (!D || bad.length) { reply(D ? `'${bad.join("', '")}' 상자가 없어요. 상자 앞에서 ${bot.PREFIX}chest add <이름> 으로 먼저 저장해 주세요` : `사용법: ${bot.PREFIX}trade from <거래 번호> <상자> [상자…] · 지금: ${t.deals.map((x, i) => `${i + 1}) ${bot.dealText(x)}`).join(', ') || '없음'}`); break }
          D.from = [...new Set(names.map(n => bot.findChestName(n)))]; bot.saveData()
          reply(`${bot.dealText(D)}: ${D.from.length ? `재료는 '${D.from.join("', '")}' 상자에서 꺼낼게요` : '상자에서 꺼내지 않고 가진 것으로만 거래할게요'}`); break
        }
        if (a === 'del' || a === '삭제') {
          const D = t.deals[Number(args[1]) - 1]
          if (!D) { reply(`사용법: ${bot.PREFIX}trade del <번호> · 지금: ${t.deals.map((x, i) => `${i + 1}) ${bot.dealText(x)}`).join(', ') || '없음'}`); break }
          t.deals = t.deals.filter(x => x !== D); bot.saveData(); reply(`거래 삭제: ${bot.dealText(D)}`); break
        }
        if (['on', '켬', '켜기'].includes(a)) { t.enabled = true; bot.saveData(); reply(`주민 거래를 켰어요. ${show()}`); break }
        if (['off', '끔', '끄기'].includes(a)) { t.enabled = false; bot.saveData(); reply('주민 거래를 껐어요'); break }
        reply(`${show()}\n명령: ${bot.PREFIX}trade on|off|now|look · from <거래 번호> <상자…> · to <상자…> · area <장소> [반경] [높이] · times <시간…> · add <직업> <줄 것> <받을 것> [개수|가득] · del <번호>`); break
      }
      case 'suicide': case '자살': {
        if (!/^(yes|네|응|확인)$/i.test(args[0] || '')) {
          const plan = bot.suicidePlan()
          reply(plan ? `${bot.withRo(plan.text)} 죽을 수 있어요. 가진 아이템은 그 자리에 떨어뜨려요. 정말 하려면 ${bot.PREFIX}${cmd} yes` : `지금은 스스로 죽을 방법이 없어요 (근처 깊은 물, 걸어갈 수 있는 ${bot.deadlyDrop()}칸 넘는 낭떠러지, 단축바 블록 ${bot.deadlyDrop()}개 중 하나가 필요해요)`)
          break
        }
        bot.startSuicide(reply)
        break
      }

      // ----- blocks (world.js) -----
      // !block            → the block under whoever typed it (and under the bot)
      // !block x y z      → the block at those coordinates
      case 'block': {
        const w = bot.state.world
        const show = (b, where) => (b ? `${where}: ${b.name}${Object.keys(b.properties || {}).length ? ` (${Object.entries(b.properties).slice(0, 3).map(([k, v]) => `${k}=${v}`).join(', ')})` : ''}` : `${where}: 그 위치의 땅 정보가 아직 없어요 (봇에게서 너무 멀어요)`)
        if (args.length === 3 && args.every(a => Number.isFinite(Number(a)))) {
          const [x, y, z] = args.map(Number)
          reply(show(w.blockAt(x, y, z), `(${x}, ${y}, ${z})`))
          break
        }
        const parts = []
        const speaker = from && bot.findPlayer(arg || from)
        if (speaker) {
          const f = bot.toFeet(speaker.pos); const g = w.groundBelow(f.x, f.y - 0.01, f.z)
          parts.push(show(g, `${speaker.name}님 발밑 y=${g?.y ?? '?'}`))
        } else if (arg) parts.push(`${arg}님이 봇 근처에 안 보여요`)
        if (bot.state.me.pos) {
          const f = bot.toFeet(bot.state.me.pos); const g = w.groundBelow(f.x, f.y - 0.01, f.z)
          parts.push(show(g, `봇 발밑 y=${g?.y ?? '?'}`))
        }
        reply(parts.join(' / ') || '아직 위치를 몰라요')
        break
      }
      // !find <블록> [반경]  → nearest matching blocks around whoever typed it (or the bot)
      case 'find': {
        const w = bot.state.world
        const r = Number(args.at(-1))
        const radius = Number.isFinite(r) && args.length > 1 ? Math.max(4, Math.min(96, r)) : 32
        const term = (Number.isFinite(r) && args.length > 1 ? args.slice(0, -1) : args).join(' ')
        if (!term) { reply(`사용법: ${bot.PREFIX}find <블록> [반경] (예: ${bot.PREFIX}find diamond 48, ${bot.PREFIX}find 상자)`); break }
        const names = w.matchNames(bot.BLOCK_ALIASES[term] || term)
        if (!names.length) { reply(`'${term}' 이름의 블록을 모르겠어요 (영어 ID로 써보세요, 예: iron_ore)`); break }
        const speaker = from && bot.findPlayer(from)
        const origin = speaker ? bot.toFeet(speaker.pos) : bot.state.me.pos && bot.toFeet(bot.state.me.pos)
        if (!origin) { reply('아직 위치를 몰라요'); break }
        const found = w.find(names, origin, radius).filter(b => bot.canSeeBlock(b, radius + 64)).slice(0, 200) // no x-ray: only what the bot can see
        if (!found.length) { reply(`${speaker ? speaker.name + '님' : '봇'} 주변 ${radius}블록 안에 봇 눈에 보이는 ${term} 없어요 (땅속이나 벽 너머는 못 봐요)`); break }
        const kinds = [...new Set(found.map(f => f.name))]
        const near = found.slice(0, 3).map(f => `${f.name} (${f.x}, ${f.y}, ${f.z}) ${f.distance.toFixed(0)}m`)
        reply(`${speaker ? speaker.name + '님' : '봇'} 주변 ${radius}블록: ${term} ${found.length}개${kinds.length > 1 ? ` (${kinds.join(', ')})` : ''} / 가까운 곳: ${near.join(', ')}`.slice(0, 480))
        bot.log('info', `블록 찾기 '${term}': ${found.length}개 — ${found.slice(0, 60).map(f => `(${f.x}, ${f.y}, ${f.z})`).join(' ')}`)
        break
      }
      case 'sleep': {
        const r = Number(arg)
        bot.startSleep(Number.isFinite(r) && arg ? Math.max(4, Math.min(64, r)) : 24, reply)
        break
      }
      case 'fish': case '낚시':
        bot.fishCommand(args[0], reply)
        break
      case 'stock': case '보급': bot.stockCommand(args, reply); break // tasks/stock.js
      case 'mend': case '수선': bot.mendCommand(args, reply); break // tasks/mend.js
      case 'field': case '농경지': bot.fieldCommand(args, from, reply); break // tasks/farm.js
      case 'farm': case '농사': bot.farmCommand(args, reply); break
      case 'wake':
        bot.wake(reply)
        break
      // !biome            → the speaker's and the bot's biome
      // !biome <이름>      → that player's biome;  !biome all → everyone in view
      // !biome alert on|off → biome-change announcements
      case 'biome': {
        const a0 = (args[0] || '').toLowerCase()
        if (a0 === 'alert' || a0 === '알림') {
          const v = (args[1] || '').toLowerCase()
          if (!['on', 'off', '켬', '끔'].includes(v)) { reply(`바이옴 알림: ${bot.data.settings.biomeAlerts ? '켜짐' : '꺼짐'} (바꾸려면 ${bot.PREFIX}biome alert on|off)`); break }
          bot.updateSettings({ biomeAlerts: v === 'on' || v === '켬' }, from || '터미널')
          reply(`바이옴 알림을 ${bot.data.settings.biomeAlerts ? '켰어요' : '껐어요'}`)
          break
        }
        const line = (name, pos) => { const b = bot.biomeOf(pos); return `${name}: ${b ? b.ko : '알 수 없음 (땅 정보 없음)'}` }
        if (a0 === 'all' || a0 === '전체') {
          const list = [line('봇', bot.state.me.pos), ...[...bot.state.entities.values()].map(e => line(e.name, e.pos))]
          reply(list.join(' / ').slice(0, 480))
          break
        }
        const parts = []
        const who = arg ? bot.findPlayer(arg) : from && bot.findPlayer(from)
        if (who) parts.push(line(`${who.name}님`, who.pos))
        else if (arg) parts.push(`${arg}님이 봇 근처에 안 보여요`)
        parts.push(line('봇', bot.state.me.pos))
        reply(parts.join(' / '))
        break
      }
      case 'world': {
        const s = bot.state.world.summary()
        reply(`불러온 땅: 청크 ${s.columns}개, 섹션 ${s.sections}개 (${s.dimension}${s.radiusChunks ? `, 반경 약 ${s.radiusChunks}청크` : ''})${s.errors ? `, 해석 오류 ${s.errors}건` : ''}`)
        break
      }

      // ----- places -----
      // !save <이름>          → the position of whoever typed it (bot's position if they're out of sight / terminal)
      // !save <이름> <x> <y> <z> → those coordinates
      case 'save': {
        if (!arg) { reply(`사용법: ${bot.PREFIX}save <장소 이름> (지금 내 위치) 또는 ${bot.PREFIX}save <장소 이름> <x> <y> <z>`); break }
        let name = arg; let pos; let source
        const tail = args.slice(-3)
        if (args.length >= 4 && tail.every(a => a !== '' && Number.isFinite(Number(a)))) {
          name = args.slice(0, -3).join(' ')
          pos = { x: +tail[0], y: +tail[1], z: +tail[2] }; source = '입력한 좌표'
        } else {
          const speaker = from && bot.findPlayer(from)
          if (speaker) { pos = bot.toFeet(speaker.pos); source = `${speaker.name}님 위치` } else if (bot.state.me.pos) {
            pos = bot.toFeet(bot.state.me.pos); source = from ? `봇 위치 (${from}님이 봇 근처에 안 보여서)` : '봇 위치'
          } else { reply('아직 위치를 몰라요'); break }
          pos.dim = bot.state.world.dimension // (someone we see is in our dimension) — typed coordinates: a new place is
        } //                                       where the bot is, a moved one stays in its own
        try {
          const r = bot.places.save(name, pos, from || '터미널')
          reply(`'${r.name}' ${r.overwritten ? '장소를 새 위치로 바꿨어요' : '장소를 저장했어요'}: ${placeText(r.pos)} (${source})`)
        } catch (err) { reply(err.message) }
        break
      }
      case 'places': { // by dimension, like the chests: !places [nether|overworld|end] for one of them
        const only = dimWord(args[0])
        const all = Object.entries(bot.data.bookmarks)
        if (!all.length) { reply(`저장된 장소가 없어요. ${bot.PREFIX}save <장소 이름> 으로 저장하세요`); break }
        const groups = ['overworld', 'nether', 'end'].filter(d => !only || d === only).map(d => {
          const list = all.filter(([, p]) => bot.placeDim(p) === d).map(([n, p]) => `${n}${p.portal ? '[지옥문]' : ''}(${Math.round(p.x)}, ${Math.round(p.y)}, ${Math.round(p.z)})`)
          return list.length ? `${bot.DIM_KO[d]} ${list.length}곳: ${list.join(', ')}` : null
        }).filter(Boolean)
        reply(groups.length ? `저장된 장소 — ${groups.join(' / ')}`.slice(0, 480) : `${bot.DIM_KO[only]}에 저장된 장소가 없어요`)
        break
      }
      case 'place': {
        const name = bot.findPlaceName(arg)
        if (!name) { reply(arg ? `'${arg}' 장소가 없어요` : `사용법: ${bot.PREFIX}place <장소 이름>`); break }
        const p = bot.data.bookmarks[name]
        const here = bot.placeDim(p) === bot.state.world.dimension
        const d = bot.state.me.pos ? (here ? ` · 봇에서 ${bot.dist2d(bot.toFeet(bot.state.me.pos), p).toFixed(0)}블록` : ` · 봇은 ${bot.DIM_KO[bot.state.world.dimension]}에 있어요`) : ''
        reply(`${name}: ${placeText(p)}${d}`)
        break
      }
      case 'delplace':
        try { reply(`'${bot.places.remove(arg, from || '터미널')}' 장소를 지웠어요`) } catch (err) { reply(err.message) }
        break
      // !rename <옛 이름> <새 이름> — the old name may contain spaces; the longest matching saved name wins
      case 'rename': {
        const lower = arg.toLowerCase()
        const old = Object.keys(bot.data.bookmarks).filter(n => lower.startsWith(n.toLowerCase() + ' ')).sort((a, b) => b.length - a.length)[0]
        if (!old) { reply(`사용법: ${bot.PREFIX}rename <옛 이름> <새 이름>`); break }
        try {
          const r = bot.places.rename(old, arg.slice(old.length + 1), from || '터미널')
          reply(`'${r.from}' 이름을 '${r.to}' (으)로 바꿨어요`)
        } catch (err) { reply(err.message) }
        break
      }

      // ----- stay (keep a spot occupied, e.g. to keep a farm's chunks running) -----
      case 'stay': {
        let pos
        if (arg) {
          pos = bot.data.bookmarks[bot.findPlaceName(arg)]
          if (!pos) { reply(`'${arg}' 장소가 없어요`); break }
          if (bot.placeDim(pos) !== bot.state.world.dimension) { reply(`${bot.withI(bot.findPlaceName(arg))} ${bot.DIM_KO[bot.placeDim(pos)]}에 있어요. 먼저 ${bot.PREFIX}go ${bot.findPlaceName(arg)} 로 가서 ${bot.PREFIX}stay 해 주세요`); break }
          pos = { x: pos.x, y: pos.y, z: pos.z }
        } else if (bot.state.me.pos) {
          pos = bot.toFeet(bot.state.me.pos)
        } else { reply('아직 봇 위치를 몰라요'); break }
        bot.data.stays[bot.stayKey()] = { ...pos, dim: bot.state.world.dimension }; bot.saveData()
        bot.followTarget = ''; bot.gotoTarget = null; bot.cancelTasks()
        reply(`이 자리(${bot.fmt(pos)})를 지킬게요. 죽거나 재접속해도 돌아와요. 끄려면 ${bot.PREFIX}unstay`)
        bot.log('info', `자리 지키기: ${bot.fmt(pos)}`)
        break
      }
      case 'unstay':
        delete bot.data.stays[bot.stayKey()]
        bot.saveData()
        reply('자리 지키기를 껐어요 (이 월드)')
        bot.log('info', '자리 지키기 해제')
        break

      // ----- alert settings -----
      case 'watch': case '몹알림': // 모을 몹 알림 (mobwatch.js)
        bot.watchCmd(args, reply)
        break
      case 'roadblocks': case 'roadblock': case '도로블록': // the nether road's blocks on the map (worldmap.js)
        bot.roadBlocksCmd(args, reply)
        break
      case 'mobs': {
        const [sub, ...rest] = args
        const list = rest.join(' ').split(/[,，]/).map(x => x.trim()).filter(Boolean)
        const cur = bot.data.settings.alertMobs
        try {
          switch ((sub || '').toLowerCase()) {
            case '':
            case 'list': {
              const names = cur.map(bot.mobLabel)
              reply(`경고 몹 ${names.length}종 (범위 ${bot.data.settings.alertRadius}블록): ${names.join(', ') || '없음'}`.slice(0, 480))
              return
            }
            case 'add': {
              const ids = list.map(bot.resolveMob)
              const bad = list.filter((x, i) => !ids[i])
              if (!list.length || bad.length) { reply(`사용법: ${bot.PREFIX}mobs add 엔더맨, 피글린 ${bad.length ? `(모르는 이름: ${bad.join(', ')})` : ''}`); return }
              bot.updateSettings({ alertMobs: [...cur, ...ids] }, from || '터미널')
              reply(`추가했어요: ${ids.map(bot.mobLabel).join(', ')} (지금 ${bot.data.settings.alertMobs.length}종)`)
              return
            }
            case 'remove': case 'del': {
              const ids = list.map(bot.resolveMob).filter(Boolean)
              if (!ids.length) { reply(`사용법: ${bot.PREFIX}mobs remove 거미, 슬라임`); return }
              bot.updateSettings({ alertMobs: cur.filter(m => !ids.includes(m)) }, from || '터미널')
              reply(`뺐어요: ${ids.map(bot.mobLabel).join(', ')} (지금 ${bot.data.settings.alertMobs.length}종)`)
              return
            }
            case 'all':
              bot.updateSettings({ alertMobs: bot.HOSTILE_IDS }, from || '터미널')
              reply(`적대적인 몹 ${bot.HOSTILE_IDS.length}종 모두 경고할게요`)
              return
            case 'none': case 'off':
              bot.updateSettings({ alertMobs: [] }, from || '터미널')
              reply(`몹 경고를 껐어요. 다시 켜려면 ${bot.PREFIX}mobs all`)
              return
            default:
              reply(`사용법: ${bot.PREFIX}mobs, ${bot.PREFIX}mobs add <몹>, ${bot.PREFIX}mobs remove <몹>, ${bot.PREFIX}mobs all, ${bot.PREFIX}mobs none`)
          }
        } catch (err) { reply(err.message) }
        break
      }
      case 'range': {
        if (!arg) { reply(`몹 인식 범위: ${bot.data.settings.alertRadius}블록 (바꾸려면 ${bot.PREFIX}range <${bot.RADIUS_MIN}~${bot.RADIUS_MAX}>)`); break }
        try {
          bot.updateSettings({ alertRadius: arg }, from || '터미널')
          reply(`몹 인식 범위를 ${bot.data.settings.alertRadius}블록으로 바꿨어요`)
        } catch (err) { reply(err.message) }
        break
      }
      case 'weather': {
        const [kindText, onText] = args.map(a => a.toLowerCase())
        const wa = bot.data.settings.weatherAlerts
        if (!kindText) {
          reply(`지금 날씨: ${bot.weatherName(bot.state.weather)} / 알림: 뇌우 ${wa.thunder ? '켬' : '끔'}, 비 ${wa.rain ? '켬' : '끔'}`)
          break
        }
        const kind = { thunder: 'thunder', 뇌우: 'thunder', rain: 'rain', 비: 'rain' }[kindText]
        const on = { on: true, 켬: true, 켜기: true, off: false, 끔: false, 끄기: false }[onText]
        if (!kind || on === undefined) { reply(`사용법: ${bot.PREFIX}weather thunder on|off, ${bot.PREFIX}weather rain on|off`); break }
        bot.updateSettings({ weatherAlerts: { [kind]: on } }, from || '터미널')
        reply(`${kind === 'thunder' ? '뇌우' : '비'} 알림을 ${on ? '켰어요' : '껐어요'}`)
        break
      }

      // ----- reminders -----
      case 'remind': {
        const [when, ...rest] = args
        const ms = bot.parseDuration(when)
        const text = rest.join(' ')
        if (!ms || !text) { reply(`사용법: ${bot.PREFIX}remind <10m|1h30m|45s> <내용>`); break }
        bot.data.reminders.push({ id: randomUUID().slice(0, 8), due: Date.now() + ms, who: from, text }); bot.saveData()
        reply(`${bot.formatDuration(ms)} 뒤에 알려드릴게요: ${text}`)
        bot.log('info', `알림 예약 (${bot.formatDuration(ms)} 뒤): ${text}`)
        break
      }
      case 'every': case '예약': // !every 1h route a, b (tasks/plan.js)
        bot.everyCmd(args, from, reply)
        break
      case 'plan': case '계획': // blocks of what to do (made on the web page): tasks/plan.js
        bot.planCmd(args, from, reply)
        break
      case 'reminders': {
        const list = bot.data.reminders.map(r => `${r.text}(${bot.formatDuration(r.due - Date.now())} 뒤)`)
        reply(list.length ? `예약된 알림: ${list.join(', ')}` : '예약된 알림이 없어요')
        break
      }
      default:
        reply(`모르는 명령어예요. ${bot.PREFIX}help 를 입력해보세요`)
    }
  }

  return { handleCommand }
}
