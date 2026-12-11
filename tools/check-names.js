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
// every bot.<name> a task file uses must be in the kit (a getter in start()'s KIT block): TypeScript can't see that
const botText = fs.readFileSync(path.join(ROOT, 'bot.js'), 'utf8')
const kit = new Set([...botText.matchAll(/^ {4}get (\w+) \(\)/gm)].map(m => m[1]))
for (const f of files.slice(1)) {
  const sf = program.getSourceFile(f)
  ;(function walk (node) {
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'bot' && !kit.has(node.name.text)) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
      console.log(`${path.relative(ROOT, f)}:${line + 1}: bot.${node.name.text} is not in the kit`); n++
    }
    ts.forEachChild(node, walk)
  })(sf)
}
console.log(n ? `${n} unknown names` : 'all names found')
process.exit(n ? 1 : 0)
