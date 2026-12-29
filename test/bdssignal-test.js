// Joining a Bedrock Dedicated Server by its address (bdssignal.js, bot.js target "http://host:port"): BDS 1.26.71 takes
// NetherNet over HTTP signalling (GET /v1/join, then POST /v1/join/<id> with the whole offer). A fake BDS here.
// Run: node test/bdssignal-test.js
const http = require('http')
const { loadBot, tester } = require('./mock')
const FAKE = 18304
const m = loadBot({ port: 18303, data: { target: `http://127.0.0.1:${FAKE}` } })
const { check, done } = tester(m.print)
const B = require('../bdssignal')

// a werift-style offer: identity before m=, candidates (IPv4, IPv6, a TCP one) inside the media section
const OFFER = ['v=0', 'o=- 1 0 IN IP4 0.0.0.0', 's=-', 't=0 0', 'a=group:BUNDLE 0', 'a=extmap-allow-mixed', 'a=msid-semantic:WMS *', 'a=identity:SUQ=',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
  'a=candidate:1 1 udp 2116026367 192.168.0.14 50000 typ host generation 0 ufrag ab12',
  'a=candidate:2 1 udp 2116026367 fd7a:115c::1 50001 typ host generation 0 ufrag ab12',
  'a=candidate:3 1 tcp 2116026367 192.168.0.14 50002 typ host tcptype passive generation 0',
  'a=end-of-candidates', 'a=ice-ufrag:ab12', 'a=ice-pwd:secretsecret', 'a=ice-options:trickle', 'a=fingerprint:sha-256 AA:BB', 'a=setup:actpass', 'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:65536'].join('\r\n')

const posts = []; let reply = { status: 200, body: 'v=0\r\na=identity:SERVER\r\na=setup:active\r\n' }
const fake = http.createServer((req, res) => {
  const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
    if (req.method === 'GET' && req.url.startsWith('/v1/join')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ name: 'Test BDS', protocol: 2259, version: '1.26.71', level: 'My World', players: 1, maxPlayers: 10, gameType: 0 })) }
    posts.push({ url: req.url, type: req.headers['content-type'], body: Buffer.concat(chunks).toString() })
    res.writeHead(reply.status, { 'content-type': 'application/sdp' }); res.end(reply.body)
  })
})

;(async () => {
  await new Promise(resolve => fake.listen(FAKE, '127.0.0.1', resolve))
  { // the offer BDS answers
    const sdp = B.bdsOffer(OFFER, ['candidate:4 1 udp 1 10.0.0.5 50003 typ host generation 0'])
    const lines = sdp.trim().split('\r\n')
    const at = p => lines.findIndex(l => l.startsWith(p))
    check('offer: identity at session level, the guide\'s order, max-message-size 262144',
      at('a=identity:') > 0 && at('a=identity:') < at('m=') && at('a=ice-ufrag') > at('m=') && at('a=fingerprint') < at('a=setup:actpass') && lines.includes('a=max-message-size:262144') && lines.at(-1) === 'a=end-of-candidates', sdp)
    const cands = lines.filter(l => l.startsWith('a=candidate'))
    check('… IPv4 UDP candidates only (also the trickled one), without the ufrag tail', cands.length === 2 && cands.every(c => c.endsWith('generation 0')) && cands.some(c => c.includes('10.0.0.5')), cands.join(' | '))
    check('server address: http://host:port only', B.isServerAddress('http://127.0.0.1:19132') && B.isServerAddress('https://a.b:443/') && !B.isServerAddress('Lee GerMer') && !B.isServerAddress('http://x/y'))
  }
  { // the signal: one POST after the candidates, the answer back without its a=identity; an error code → error
    const s = new B.HttpSignal(`http://127.0.0.1:${FAKE}`, { waitMs: 50 })
    const got = new Promise(resolve => { s.on('signal', resolve); s.on('error', resolve) })
    s.write({ type: 'CONNECTREQUEST', connectionId: -5n, data: OFFER, networkId: '1' })
    s.write({ type: 'CANDIDATEADD', connectionId: -5n, data: 'candidate:9 1 udp 1 10.1.1.1 4 typ host generation 0', networkId: '1' })
    const sig = await got
    const p = posts.at(-1)
    check('signal: POST /v1/join/<our id as uint64>, application/sdp, with the late candidate', posts.length === 1 && p.url === '/v1/join/' + BigInt.asUintN(64, -5n) && p.type === 'application/sdp' && p.body.includes('10.1.1.1'), JSON.stringify(p?.url))
    check('… the answer comes back as CONNECTRESPONSE, a=identity removed', sig.type === 'CONNECTRESPONSE' && sig.connectionId === -5n && !sig.data.includes('identity') && sig.data.includes('a=setup:active'), String(sig.data || sig.message))
    reply = { status: 200, body: '37' }
    const s2 = new B.HttpSignal(`http://127.0.0.1:${FAKE}`, { waitMs: 10 })
    const err = new Promise(resolve => s2.on('error', resolve))
    s2.write({ type: 'CONNECTREQUEST', connectionId: 7n, data: OFFER, networkId: '1' })
    check('… a numeric reply (NetherNet error code): an error', /오류 37/.test((await err).message))
  }
  { // the bot with a server address as its target: straight there, no friend-world lookup
    const opts = await m.waitFor(() => m.client?.opts, 20000)
    check('bot: target is a server address → NetherNet with HTTP signalling to it, no world lookup',
      opts && opts.transport === 'nethernet' && opts.nethernet?._signallingProtocol === 'http' && opts.nethernet._signallingHost === `http://127.0.0.1:${FAKE}` && !opts.world, JSON.stringify(opts && { t: opts.transport, n: opts.nethernet, w: !!opts.world }))
    check('… version from the server (1.26.71 → the newest known, 1.26.70)', opts?.version === '1.26.70', opts?.version)
    await m.spawn(); await m.chatAll()
    const s = await (await fetch('http://127.0.0.1:18303/api/status')).json()
    check('… the world is named by the server (host "Test BDS", world "My World")', s.host === 'Test BDS' && s.world === 'My World', `${s.host} / ${s.world}`)
  }
  fake.close()
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
