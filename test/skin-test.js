// The bot's skin from the web page (skin.js, bot.js /api/skin): a 64×64 / 128×128 picture as RGBA, kept in data.json,
// sent in the login; a change makes the bot leave and join again at once.
// Run: node test/skin-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18302 })
const { check, done } = tester(m.print)
const Skin = require('../skin')

const api = async (method, body) => {
  const res = await fetch('http://127.0.0.1:18302/api/skin', method === 'GET' ? {} : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: res.status, ...(await res.json()) }
}
const picture = (w, h) => { const b = Buffer.alloc(w * h * 4); for (let i = 0; i < b.length; i += 4) { b[i] = 200; b[i + 1] = (i / 4) % 256; b[i + 2] = 40; b[i + 3] = 255 } return b.toString('base64') }

;(async () => {
  { // the login's fields (no image decoding: RGBA in, as it is)
    const s = Skin.checkSkin({ width: 64, height: 64, data: picture(64, 64), slim: true })
    const L = Skin.loginSkin(s)
    const patch = JSON.parse(Buffer.from(L.SkinResourcePatch, 'base64').toString())
    check('login skin: classic picture, slim arms, no persona', L.SkinData === s.data && L.SkinImageWidth === 64 && L.ArmSize === 'slim' && L.PersonaSkin === false && patch.geometry.default === 'geometry.humanoid.customSlim' && /^Custom/.test(L.SkinId))
    let bad = ''; try { Skin.checkSkin({ width: 32, height: 32, data: picture(32, 32) }) } catch (err) { bad = err.message }
    check('… a 32×32 picture: refused', /64×64/.test(bad), bad)
  }

  await m.spawn()
  await m.chatAll()
  const sent = []
  m.hooks.push(name => { if (name === 'player_skin') sent.push(name) })

  { // nothing set: the default skin
    const r = await api('GET')
    check('no skin yet: the default (the library\'s own in the login)', r.status === 200 && r.skin === null && !/^Custom/.test(m.client.opts.skinData?.SkinId || ''))
  }
  { // in a world: saved, and the bot leaves and joins again at once — the new login carries the skin (a player_skin
    // packet in game got the bot dropped live, 1.26.70)
    const before = m.client
    const r = await api('POST', { width: 64, height: 64, data: picture(64, 64), slim: false })
    const rejoined = await m.waitFor(() => m.client !== before, 10000)
    const kept = (await api('GET')).skin; const L = m.client.opts.skinData || {}
    check('a 64×64 skin: saved, rejoins at once', r.status === 200 && /다시 접속해서/.test(r.message) && kept?.width === 64 && kept.slim === false && !!rejoined, `${r.status} ${r.message || r.error}`)
    check('… the new login carries it (picture, wide arms, no persona); no player_skin packet', L.SkinData === kept.data && L.ArmSize === 'wide' && L.PersonaSkin === false && /^Custom/.test(L.SkinId) && sent.length === 0)
    await m.spawn(); await m.chatAll()
  }
  { // an HD skin (128×128: a body bigger than the usual 20 000 a request may be)
    const r = await api('POST', { width: 128, height: 128, data: picture(128, 128), slim: true })
    check('a 128×128 skin (≈87 000 characters): accepted', r.status === 200 && (await api('GET')).skin?.width === 128, `${r.status} ${r.message || r.error}`)
    await m.waitFor(() => m.client.opts.skinData?.ArmSize === 'slim', 10000); await m.spawn(); await m.chatAll()
  }
  { // wrong ones
    const r1 = await api('POST', { width: 64, height: 32, data: picture(64, 32) })
    const r2 = await api('POST', { width: 64, height: 64, data: picture(64, 32) })
    check('a 64×32 picture, or data not matching the size: refused, the kept skin unchanged', r1.status === 400 && r2.status === 400 && (await api('GET')).skin?.width === 128, `${r1.error} / ${r2.error}`)
  }
  { // back to the default
    const before = m.client
    const r = await api('POST', { action: 'reset' })
    await m.waitFor(() => m.client !== before, 10000)
    check('reset: the default skin again, rejoined with the library\'s own', r.status === 200 && (await api('GET')).skin === null && !/^Custom/.test(m.client.opts.skinData?.SkinId || ''), r.message)
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
