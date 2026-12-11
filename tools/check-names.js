// Every name bot.js and tasks/*.js use must exist where it's used (after moving code with tools/split-task.js):
// TypeScript's "Cannot find name" (2304) on the JS files, nothing else. Run: node tools/check-names.js
const path = require('path'); const fs = require('fs')
const ts = require('typescript')
const ROOT = path.join(__dirname, '..')
const files = [path.join(ROOT, 'bot.js'), ...(fs.existsSync(path.join(ROOT, 'tasks')) ? fs.readdirSync(path.join(ROOT, 'tasks')).filter(f => f.endsWith('.js')).map(f => path.join(ROOT, 'tasks', f)) : [])]
const program = ts.createProgram(files, { allowJs: true, checkJs: true, noEmit: true, target: ts.ScriptTarget.ES2022, lib: ['lib.es2022.d.ts'], types: [] })
const IGNORE = new Set(['require', 'module', 'process', '__dirname', 'Buffer', 'global', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'console', 'URL', 'fetch', 'AbortController', 'TextDecoder', 'TextEncoder', 'structuredClone', 'queueMicrotask', 'exports', 'URLSearchParams'])
let n = 0
for (const f of files) {
  for (const d of program.getSemanticDiagnostics(program.getSourceFile(f))) {
    if (d.code !== 2304 && d.code !== 2552) continue
    const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ')
    const m = msg.match(/name '([^']+)'/)
    if (m && IGNORE.has(m[1])) continue
    const { line } = d.file.getLineAndCharacterOfPosition(d.start)
    console.log(`${path.relative(ROOT, f)}:${line + 1}: ${msg}`); n++
  }
}
console.log(n ? `${n} unknown names` : 'all names found')
process.exit(n ? 1 : 0)
