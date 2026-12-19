// The nether road's blocks (a setting, asked for 2026-12-19): !roadblocks on a bot on its own (no manager) — the list
// saved in data.json, the page's live map (api/map roadCells) painting the blocks of the list. Run: node test/roadblocks-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18171 })
const { check, done } = tester(m.print)
const map = async () => (await fetch('http://127.0.0.1:18171/api/map?r=16')).json()
const roadAt = (d, x, z) => { const size = 2 * d.r + 1; return (d.roadCells || []).includes((z - d.center.z + d.r) * size + (x - d.center.x + d.r)) }
const ask = async (line, words) => { const n = m.chats().length; m.say('Eking The God', line); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), 5000)) || '(답 없음)' }

;(async () => {
  await m.spawn()
  await m.chatAll()
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])
  m.client.emit('change_dimension', { dimension: 1, position: { x: 3.5, y: 32.62, z: 5.5 }, respawn: false })
  await m.wait(300)
  // a road at y 14 along z 0: cobblestone for x < 0, blackstone for x ≥ 0 (air on it at 15–16); the bot up at y 31
  await m.sendTerrain(-1, -1, 0, 0, (x, z) => {
    const road = z === 0 ? (x < 0 ? 'cobblestone' : 'blackstone') : null
    const out = [{ y: 0, name: 'bedrock' }]
    for (let y = 1; y <= 30; y++) if (!(road && (y === 15 || y === 16))) out.push({ y, name: road && y === 14 ? road : 'netherrack' })
    return out
  })
  m.client.emit('move_player', { runtime_id: 1n, position: { x: 3.5, y: 32.62, z: 5.5 }, mode: 'teleport' })
  await m.wait(300)

  let d = await map()
  check('the nether: cobblestone road under the land is road on the live map', d.dimension === 'nether' && roadAt(d, -5, 0) && !roadAt(d, 5, 0) && !roadAt(d, -5, 3), JSON.stringify({ dim: d.dimension, n: d.roadCells?.length }))
  let r = await ask('!roadblocks', ['지옥 도로 블록'])
  check('!roadblocks: the default list', /3가지: 조약돌\(cobblestone\), 심층암 조약돌\(cobbled_deepslate\), 심층암\(deepslate\)/.test(r), r)
  r = await ask('!roadblocks add 흑암', ['넣었어요', '이상해요'])
  check('!roadblocks add 흑암 → blackstone', /흑암\(blackstone\)/.test(r) && global.__botData.roadBlocks?.includes('blackstone'), r)
  d = await map()
  check('… the live map: blackstone road too', roadAt(d, 5, 0) && roadAt(d, -5, 0))
  r = await ask('!도로블록 del 조약돌', ['뺐어요', '없어요'])
  d = await map()
  check('!도로블록 del 조약돌 → saved, cobblestone not road any more', /뺐어요/.test(r) && !global.__botData.roadBlocks.includes('cobblestone') && !roadAt(d, -5, 0) && roadAt(d, 5, 0), r)
  r = await ask('!roadblocks add 돌!!', ['이상해요', '넣었어요'])
  check('a name that can\'t be a block: refused, the list unchanged', /이상해요/.test(r) && global.__botData.roadBlocks.join() === 'cobbled_deepslate,deepslate,blackstone', r)
  r = await ask('!roadblocks reset', ['기본으로'])
  check('!roadblocks reset', global.__botData.roadBlocks.join() === 'cobblestone,cobbled_deepslate,deepslate', r)

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
