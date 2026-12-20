// A bot told to leave (web / !disconnect) stays out after a restart — its own or the manager's (asked 2026-12-20:
// "매니저 재시작하면 봇이 이전 접속 상태 그대로"); !connect then joins and forgets it. Run: node test/restart-offline-test.js
const { loadBot, tester } = require('./mock')
const PORT = 18199
const m = loadBot({ port: PORT, data: { offline: true, target: 'Lee GerMer' } })
const { check, done } = tester(m.print)
const status = async () => (await (await fetch(`http://127.0.0.1:${PORT}/api/status`)).json())

;(async () => {
  await m.wait(1500)
  let d = await status()
  check('started after a "disconnect": stays out', !m.client && d.connected === false && d.conn.status === 'offline' && d.conn.offline === true, JSON.stringify(d.conn))
  check('… and says so in the log', m.logs.some(l => l.includes('접속을 끊어 둔 상태라 접속하지 않아요')))
  const r = await (await fetch(`http://127.0.0.1:${PORT}/api/connect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()
  await m.waitFor(() => m.client, 3000)
  d = await status()
  check('connect: joins the friend it had', !!m.client && d.conn.status === 'connecting' && d.conn.target === 'Lee GerMer', `${r.message} / ${JSON.stringify(d.conn)}`)
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
