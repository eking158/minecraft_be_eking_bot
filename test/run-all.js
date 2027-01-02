// Runs every test/*-test.js in parallel (each has its own web port and temp folder).
// npm test                  all tests, TEST_JOBS at a time (default: half the CPU cores, at most 8)
// npm test -- combat nav    only the tests whose file name contains one of the words
// TEST_JOBS=1 npm test      one at a time, like before
const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

// shortcut: hand-kept list of the slowest files so they start first; update it when another test grows past a minute
const SLOW = ['combat', 'trade-stock', 'dig-area', 'dig-keep', 'fill-area', 'replace-area', 'chop-area', 'chop-wide', 'chop-ledge', 'escape', 'nav', 'portal', 'mine', 'mine-bare', 'mine-worn', 'mine-water', 'mine-stuck', 'road', 'recover', 'boat', 'suicide', 'farm', 'farm-hay', 'trade', 'trade-craft']
const rank = f => { const i = SLOW.findIndex(s => f === `${s}-test.js`); return i < 0 ? SLOW.length : i }

const words = process.argv.slice(2)
const files = fs.readdirSync(__dirname).filter(f => f.endsWith('-test.js'))
  .filter(f => !words.length || words.some(w => f.includes(w)))
  .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
if (!files.length) { console.log('테스트를 못 찾았어요:', words.join(' ')); process.exit(1) }

const jobs = Math.min(files.length, Math.max(1, Number(process.env.TEST_JOBS) || Math.min(8, Math.floor(os.cpus().length / 2))))
const LIMIT = 10 * 60 * 1000 // one test file may not take longer than this
const started = Date.now()
const failed = []
let next = 0

function run (file) {
  return new Promise(resolve => {
    const t0 = Date.now()
    const child = spawn(process.execPath, [path.join(__dirname, file)], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { out += d })
    const timer = setTimeout(() => { out += `\n(${LIMIT / 60000}분이 지나 멈췄어요)`; child.kill('SIGKILL') }, LIMIT)
    child.on('close', code => {
      clearTimeout(timer)
      const s = ((Date.now() - t0) / 1000).toFixed(1)
      if (code === 0) console.log(`✓ ${file} ${s}s`)
      else { console.log(`✗ ${file} ${s}s (종료 코드 ${code})\n${out.trimEnd()}\n`); failed.push(file) }
      resolve()
    })
  })
}

async function worker () { while (next < files.length) await run(files[next++]) }

Promise.all(Array.from({ length: jobs }, worker)).then(() => {
  const s = ((Date.now() - started) / 1000).toFixed(0)
  console.log(failed.length ? `\n실패 ${failed.length}/${files.length}: ${failed.join(' ')} (${s}초)` : `\n모두 통과 ${files.length}개 (${s}초, 동시에 ${jobs}개)`)
  process.exit(failed.length ? 1 : 0)
})
