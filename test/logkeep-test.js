// Old logs/<date>.log files are deleted (config.logKeepDays), without touching the real logs/ folder:
// the folder listing and the deletes are faked here.
// Run: node test/logkeep-test.js
const fs = require('fs')
const path = require('path')
const LOGS = path.join(__dirname, '..', 'logs')
const day = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10)
const files = [`${day(0)}.log`, `${day(2)}.log`, `${day(3)}.log`, `${day(4)}.log`, `${day(30)}.log`, 'chunk-samples', 'notes.txt']
const gone = []
const oD = fs.readdirSync; const oU = fs.unlinkSync
fs.readdirSync = (d, ...a) => (path.resolve(String(d)) === LOGS ? [...files] : oD(d, ...a))
fs.unlinkSync = (f, ...a) => (path.dirname(path.resolve(String(f))) === LOGS ? gone.push(path.basename(f)) : oU(f, ...a))

const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18108, config: { logKeepDays: 3 } })
const { check, done } = tester(m.print)

;(async () => {
  await m.wait(300)
  check('logKeepDays 3: logs older than 3 days deleted', gone.sort().join() === [`${day(30)}.log`, `${day(4)}.log`].sort().join(), gone.join(' '))
  check('… today\'s and recent ones kept, other files never touched', !gone.some(f => [`${day(0)}.log`, `${day(2)}.log`, `${day(3)}.log`, 'chunk-samples', 'notes.txt'].includes(f)))
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
