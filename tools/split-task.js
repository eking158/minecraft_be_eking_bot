// Moves one part of bot.js's start() into tasks/<name>.js (docs/statemachine-plan.md, file split).
//
//   node tools/split-task.js <name> <first line> <last line> [--dry]
//   (<name>: tasks/<name>.js; with a folder, e.g. core/commands: core/commands.js)
//
// The lines must be whole statements directly inside start(). The TypeScript parser (already in node_modules)
// finds every name the moved code uses that lives elsewhere in bot.js — in start() or at the top of the file — and
// rewrites it as bot.<name>. bot is the bot's kit: one object in start() with a getter (and a setter for `let`s) per
// name the task files use (the generated block between the KIT markers). What the moved code declares and the
// rest of bot.js still uses comes back from the task file:  const { a, b } = require('./tasks/<name>')(bot)
// Top-level requires the moved code uses (Job, Phases, Pathfinder…) are required in the task file itself.
// Run `npx tsc` check afterwards (tools/check-names.js) and the tests.
const fs = require('fs')
const path = require('path')
const ts = require('typescript')

const ROOT = path.join(__dirname, '..')
const BOT = path.join(ROOT, 'bot.js')
const [name, a, b, dry] = process.argv.slice(2)
if (!name || !a || !b) { console.error('usage: node tools/split-task.js <name> <first line> <last line> [--dry]'); process.exit(1) }
const first = Number(a); const last = Number(b)

const text = fs.readFileSync(BOT, 'utf8')
const program = ts.createProgram([BOT], { allowJs: true, checkJs: false, noEmit: true, target: ts.ScriptTarget.ES2022, noLib: false, types: [] })
const checker = program.getTypeChecker()
const sf = program.getSourceFile(BOT)
const lineOf = pos => sf.getLineAndCharacterOfPosition(pos).line + 1

// start(): its body statements
const startFn = sf.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === 'start')
if (!startFn) throw new Error('no start()')
const body = startFn.body.statements
const moved = body.filter(s => lineOf(s.getStart(sf)) >= first && lineOf(s.getEnd()) <= last)
if (!moved.length) throw new Error('no statements in that range')
const mStart = moved[0].getFullStart(); const mEnd = moved.at(-1).getEnd()
// the range must not cut a statement in two
for (const s of body) {
  const s0 = lineOf(s.getStart(sf)); const s1 = lineOf(s.getEnd())
  if ((s0 < first && s1 >= first) || (s0 <= last && s1 > last)) throw new Error(`line range cuts a statement (${s0}-${s1})`)
}
const inMoved = pos => pos >= mStart && pos < mEnd
// the kit is called `bot` in the task file: the moved code mustn't have a name of its own like that (it would hide the kit)
for (const s of moved) (function walk (n) { if (ts.isIdentifier(n) && n.text === 'bot' && !ts.isPropertyAccessExpression(n.parent)) throw new Error(`the moved code uses the name 'bot' (line ${lineOf(n.getStart(sf))}): rename it first`); ts.forEachChild(n, walk) })(s)
const startBody = startFn.body

// names the moved code declares at its top level
const declared = new Set()
for (const s of moved) {
  if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && s.name) declared.add(s.name.text)
  if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) collectBinding(d.name, declared)
}
function collectBinding (n, set) {
  if (ts.isIdentifier(n)) set.add(n.text)
  else for (const e of n.elements) if (!ts.isOmittedExpression(e)) collectBinding(e.name, set)
}

// is this identifier a reference (not a property name, a declaration name, a label…)?
function isReference (id) {
  const p = id.parent
  if (ts.isPropertyAccessExpression(p) && p.name === id) return false
  if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p) || ts.isPropertySignature(p)) && p.name === id) return false
  if ((ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassDeclaration(p) || ts.isClassExpression(p) || ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) && p.name === id) return false
  if (ts.isBindingElement(p) && p.propertyName === id) return false
  if (ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) return false
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) return false
  return true
}

// where a name is declared: 'moved' (inside the moved code), 'start' (elsewhere in start()), 'module' (top of bot.js), null (global)
function home (id) {
  const sym = ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id)
  const decl = sym?.declarations?.[0] || sym?.valueDeclaration
  if (!decl || decl.getSourceFile() !== sf) return null
  const pos = decl.getStart(sf)
  if (inMoved(pos)) return 'moved'
  if (pos >= startBody.pos && pos < startBody.end) return 'start'
  if (startFn.parameters.some(p => p.pos <= pos && pos < p.end)) return 'start'
  return 'module'
}
// the declaration statement of a module-level name (to see if it's a require)
function symOf (id) { return ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id) }
function moduleDecl (id) {
  const sym = symOf(id); const decl = sym?.declarations?.[0]
  let n = decl; while (n && n.parent && n.parent !== sf) n = n.parent
  return n
}
function isLet (id) {
  const sym = symOf(id); const decl = sym?.declarations?.[0]
  if (!decl || !ts.isVariableDeclaration(decl)) return false
  return !(decl.parent.flags & ts.NodeFlags.Const)
}

const edits = [] // { pos, end, text }
const kitNames = new Map() // name → { let }
const requires = new Map() // statement text → names
function visit (n) {
  if (ts.isIdentifier(n) && isReference(n)) {
    const h = home(n)
    if (h === 'start' || h === 'module') {
      const decl = h === 'module' ? moduleDecl(n) : null
      const req = decl && ts.isVariableStatement(decl) && /\brequire\(/.test(decl.getText(sf)) ? decl : null
      if (req) { if (!requires.has(req)) requires.set(req, new Set()); requires.get(req).add(n.text) }
      else {
        const p = n.parent
        if (ts.isShorthandPropertyAssignment(p)) edits.push({ pos: n.getStart(sf), end: n.getEnd(), text: `${n.text}: bot.${n.text}` })
        else edits.push({ pos: n.getStart(sf), end: n.getEnd(), text: `bot.${n.text}` })
        kitNames.set(n.text, { let: isLet(n) })
      }
    }
  }
  ts.forEachChild(n, visit)
}
for (const s of moved) visit(s)

// what the rest of bot.js uses of what moves out
const usedOutside = new Set()
function visitOutside (n) {
  if (n.pos >= mStart && n.end <= mEnd) return
  if (ts.isIdentifier(n) && isReference(n) && declared.has(n.text) && home(n) === 'moved') usedOutside.add(n.text)
  ts.forEachChild(n, visitOutside)
}
visitOutside(sf)
// `let`s declared by the moved code and used outside can't come back by value
for (const s of moved) {
  if (!ts.isVariableStatement(s) || (s.declarationList.flags & ts.NodeFlags.Const)) continue
  const names = new Set(); for (const d of s.declarationList.declarations) collectBinding(d.name, names)
  for (const n of names) if (usedOutside.has(n)) throw new Error(`'let ${n}' is used outside the moved code: make it a field of state first`)
}

// the moved text with the rewrites
let code = text.slice(mStart, mEnd)
for (const e of edits.sort((x, y) => y.pos - x.pos)) code = code.slice(0, e.pos - mStart) + e.text + code.slice(e.end - mStart)
code = code.replace(/^\n+/, '')
const exported = [...usedOutside].sort()
// (a destructuring require keeps only the names used here)
const reqLines = [...requires].map(([decl, used]) => {
  const d = decl.declarationList.declarations[0]
  const src = d.initializer.getText(sf).replace(/require\('\.\//g, "require('../")
  return ts.isObjectBindingPattern(d.name) ? `const { ${[...used].join(', ')} } = ${src}` : `const ${d.name.getText(sf)} = ${src}`
})
const file = `// ${name}: moved out of bot.js's start() (docs/statemachine-plan.md, file split; tools/split-task.js).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
${reqLines.join('\n')}${reqLines.length ? '\n' : ''}
module.exports = function install (bot) {
${code}

  return { ${exported.join(', ')} }
}
`
const rel = name.includes('/') ? name : `tasks/${name}`
const installLine = `  const { ${exported.join(', ')} } = require('./${rel}')(bot)\n`

console.log(`moved: lines ${lineOf(moved[0].getStart(sf))}-${lineOf(mEnd)} (${moved.length} statements)`)
console.log(`kit names used (${kitNames.size}): ${[...kitNames.keys()].sort().join(', ')}`)
console.log(`requires: ${reqLines.join(' / ') || '-'}`)
console.log(`exported back (${exported.length}): ${exported.join(', ')}`)
if (dry) process.exit(0)

// bot.js: the moved code → the install line; the kit block gets the new names
let out = text.slice(0, mStart) + '\n\n' + installLine + text.slice(mEnd).replace(/^\n/, '')
const KIT_BEGIN = '  // ---- KIT (generated by tools/split-task.js: what the task files use) ----\n'
const KIT_END = '  // ---- KIT end ----\n'
let kit = new Map()
const kb = out.indexOf(KIT_BEGIN); const ke = out.indexOf(KIT_END)
if (kb >= 0) {
  for (const m of out.slice(kb, ke).matchAll(/^ {4}get (\w+) \(\) \{ return \w+ \}(, set \w+ \(v\) \{ \w+ = v \})?,?$/gm)) kit.set(m[1], { let: !!m[2] })
}
for (const [n, v] of kitNames) kit.set(n, { let: (kit.get(n)?.let) || v.let })
kit = new Map([...kit].sort((x, y) => x[0].localeCompare(y[0])))
const kitText = KIT_BEGIN + '  const bot = {\n' + [...kit].map(([n, v]) => `    get ${n} () { return ${n} }${v.let ? `, set ${n} (v) { ${n} = v }` : ''}`).join(',\n') + '\n  }\n' + KIT_END
if (kb >= 0) out = out.slice(0, kb) + kitText + out.slice(ke + KIT_END.length)
else {
  // first time: at the top of start() (the getters are only read later, so names declared further down are fine)
  const head = 'async function start () {\n'
  const at = out.indexOf(head) + head.length
  out = out.slice(0, at) + kitText + out.slice(at)
}
fs.mkdirSync(path.dirname(path.join(ROOT, rel + '.js')), { recursive: true })
fs.writeFileSync(path.join(require('os').tmpdir(), 'bot.js.before-split'), text) // (undo: copy it back, delete the task file)
fs.writeFileSync(path.join(ROOT, rel + '.js'), file)
fs.writeFileSync(BOT, out)
console.log(`wrote ${rel}.js, bot.js updated`)
