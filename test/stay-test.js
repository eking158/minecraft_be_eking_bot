// !stay keeps one spot per world: a spot set in one world is left alone in another (live 2026-12-10: bots moved to the
// test world walked off toward their old world's spot), and an old single spot moves into the first world joined.
// Run: node test/stay-test.js
const fs = require('fs'); const path = require('path')
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18113 })
const { check, done } = tester(m.print)
const join = (host, world) => m.client.opts.world.pickSession([{ customProperties: { hostName: host, worldName: world } }])
const tp = async (x, z) => { m.client.emit('move_player', { runtime_id: 1n, position: { x, y: 65.62, z }, mode: 'teleport' }); await m.wait(300) }
const ask = async (cmd, words, ms = 3000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }
const saved = () => JSON.parse(fs.readFileSync(path.join(m.tmp, 'data.json'), 'utf8'))
const goingBack = since => m.logs.slice(since).some(l => l.includes('지킬 자리로'))
const near = (x, z) => { const p = m.botState().me.pos; return p && Math.hypot(p.x - x, p.z - z) <= 2 }

;(async () => {
  await m.spawn()
  await m.sendTerrain(-2, -2, 2, 2, () => [{ y: 63, name: 'grass_block' }])

  join('Host A', 'World A')
  let r = await ask('!stay', ['지킬게요'])
  check('world A: !stay sets the spot', r.includes('지킬게요') && saved().stays?.['host a|world a']?.x === 0.5, JSON.stringify(saved().stays))

  // another world: no spot there — not walked back to A's spot
  join('Host B', 'World B')
  await tp(12.5, 0.5)
  let since = m.logs.length
  await m.wait(2500)
  check('world B: A\'s spot is left alone', !goingBack(since) && near(12.5, 0.5), JSON.stringify(m.botState().me.pos))
  r = await ask('!stop', ['멈췄어요'])
  check('world B: !stop doesn\'t mention keeping a spot', !r.includes('자리 지키기'), r)
  r = await ask('!stay', ['지킬게요'])
  check('world B: its own spot', saved().stays?.['host b|world b']?.x === 12.5 && saved().stays?.['host a|world a']?.x === 0.5, JSON.stringify(saved().stays))

  // back in A: walks back to A's spot
  join('Host A', 'World A')
  await tp(10.5, 0.5)
  since = m.logs.length
  const back = await m.waitFor(() => near(0.5, 0.5), 20000)
  check('world A again: walks back to A\'s spot', !!back && goingBack(since), JSON.stringify(m.botState().me.pos))

  // !unstay only clears this world's spot
  r = await ask('!unstay', ['껐어요'])
  check('!unstay: only this world\'s spot', !saved().stays['host a|world a'] && saved().stays['host b|world b']?.x === 12.5, JSON.stringify(saved().stays))

  // an old single spot (before spots were per world) moves to the first world joined
  global.__botData.stay = { x: 3.5, y: 64, z: 3.5, dim: 'overworld' }
  join('Host C', 'World C')
  check('old single spot: becomes the joined world\'s spot', saved().stays?.['host c|world c']?.x === 3.5 && saved().stay === undefined, JSON.stringify(saved()))
  check('… and says so', m.logs.some(l => l.includes('예전 자리 지키기 위치')))
  global.__botData.stay = null // an empty old key: just dropped
  join('Host D', 'World D')
  check('old empty "stay": removed, no spot made', !('stay' in saved()) && !saved().stays['host d|world d'], JSON.stringify(saved()))

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
