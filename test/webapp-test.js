// The phone shortcut (!webapp): the address goes up encrypted, only into a repository of its own, and the page
// (webapp/index.html) goes to it. Run: node test/webapp-test.js
const fs = require('fs'); const os = require('os'); const path = require('path')
const { execFileSync } = require('child_process')
const webapp = require('../webapp')
const { webSetup } = require('../webguard')
const { tester } = require('./mock')
const { check, done } = tester(console.log)

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webapp-test-'))
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
const bare = name => { const dir = path.join(tmp, name); git('init', '-q', '--bare', '-b', 'main', dir); return dir }

// the page's own script, with a browser made of these: → where it went, or what it said
async function page (hash, sealed, { up = true, stored = {} } = {}) {
  const script = /<script>([\s\S]*)<\/script>/.exec(fs.readFileSync(path.join(__dirname, '..', 'webapp', 'index.html'), 'utf8'))[1]
  const out = { msg: {}, anyway: {}, how: {}, now: {} }
  const env = {
    document: { getElementById: id => out[id] },
    location: { hash, replace: url => { out.went = url } },
    history: { replaceState: (state, title, to) => { out.kept = to } },
    localStorage: { getItem: k => stored[k], setItem: (k, v) => { stored[k] = v } },
    fetch: async url => { if (url.startsWith('address.json')) return { json: async () => sealed }; if (!up) throw new Error('unreachable'); return {} },
    setTimeout: () => {}
  }
  new Function(...Object.keys(env), script)(...Object.values(env))
  await new Promise(resolve => setTimeout(resolve, 100))
  return out
}

;(async () => {
  const url = 'https://some-new-words.trycloudflare.com'
  const key = webapp.newKey()
  const sealed = webapp.seal(key, url)
  check('the address is not readable in what goes up', !JSON.stringify(sealed).includes('trycloudflare'))
  const first = await page('#' + key, sealed)
  check('the link as handed out: stays, to be put on the home screen', !first.went && first.how.hidden === false && first.now.hidden === false && first.kept === '#go.' + key, first.kept)
  first.now.onclick(); await new Promise(resolve => setTimeout(resolve, 100))
  check('… and opens on the button', first.went === url + '/' && first.how.hidden === true)
  check('from the home-screen icon (go.): goes straight to the address', (await page('#go.' + key, sealed)).went === url + '/')
  const stored = {}; await page('#go.' + key, sealed, { stored })
  check('… and again without the #… (kept in the browser)', (await page('', sealed, { stored })).went === url + '/')
  const old = await page('#go.' + webapp.newKey(), sealed)
  check('another link\'s key: told it is an old link', !old.went && old.msg.textContent.includes('예전 링크'), old.msg.textContent)
  const down = await page('#go.' + key, sealed, { up: false })
  check('the PC not answering: waits, with a way to open anyway', !down.went && down.msg.textContent.includes('연결하는 중') && down.anyway.href === url)
  check('the tunnel off: says so', (await page('#go.' + key, { off: true })).msg.textContent.includes('꺼져'))
  check('an address that is not a tunnel\'s: not followed', !(await page('#go.' + key, webapp.seal(key, 'https://example.com'))).went)

  check('GitHub repositories only', !!webapp.repoOf('git@github.com:Someone/mc-web.git') && !!webapp.repoOf('https://github.com/Someone/mc-web') && !webapp.repoOf('/tmp/x') && !webapp.repoOf('--upload-pack=x'))
  check('its GitHub Pages address', webapp.pageUrl('git@github.com:Someone/mc-web.git') === 'https://someone.github.io/mc-web/' && webapp.pageUrl('https://github.com/Someone/someone.github.io') === 'https://someone.github.io/')

  const repo = bare('shortcut.git')
  await webapp.publish(repo, sealed)
  await webapp.publish(repo, { off: true })
  await webapp.publish(repo, { off: true })
  const show = f => git('-C', repo, 'show', `main:${f}`)
  check('published: the page, its icon and the latest address', git('-C', repo, 'ls-tree', '--name-only', 'main').split('\n').filter(Boolean).join() === 'address.json,icon.png,index.html' && show('address.json') === '{"off":true}')
  check('… a commit each time, not under the owner\'s name', git('-C', repo, 'log', '--format=%an %ae', 'main').trim().split('\n').join() === 'bot bot@localhost,bot bot@localhost,bot bot@localhost')

  const other = bare('code.git'); const work = path.join(tmp, 'work')
  git('clone', '-q', other, work); fs.writeFileSync(path.join(work, 'bot.js'), 'x')
  git('-C', work, 'add', '-A'); git('-C', work, '-c', 'user.name=a', '-c', 'user.email=a@b', 'commit', '-qm', 'code'); git('-C', work, 'push', '-q', 'origin', 'HEAD:main')
  const refused = await webapp.publish(other, sealed).then(() => '', err => err.message)
  check('a repository with other files: refused, left as it was', refused.includes('다른 파일') && git('-C', other, 'ls-tree', '--name-only', 'main').trim() === 'bot.js', refused)

  let asks = 0
  const resolver = { resolve4: async () => { if (++asks < 3) throw new Error('ENOTFOUND') } }
  check('a new address is waited for until it resolves', await webapp.waitForName('x', () => false, { resolver, every: 1 }) && asks === 3)

  // !webapp and a new tunnel address
  const up = []
  webapp.publish = async (to, payload) => up.push([to, payload])
  webapp.waitForName = async () => true
  let web = {}
  const setup = webSetup({ port: 1, root: tmp, prefix: '!', log: () => {}, web: () => web, setWeb: v => { web = v }, announce: () => {} })
  const bad = (() => { try { setup.webappCommand('here'); return '' } catch (err) { return err.message } })()
  check('!webapp with something else: told the form', bad.includes('!webapp git@github.com'), bad)
  const said = setup.webappCommand('git@github.com:someone/mc-web.git')
  const link = setup.appLink()
  check('!webapp <repository>: the link to hand out', link.startsWith('https://someone.github.io/mc-web/#') && said.includes(link), said)
  await new Promise(resolve => setTimeout(resolve, 50))
  setup.tunnel.set('on', { url })
  await new Promise(resolve => setTimeout(resolve, 50))
  check('a new tunnel address: goes up, readable with the link', up.length === 2 && up[0][1].off === true && (await page('#go.' + link.split('#')[1], up[1][1])).went === url + '/', JSON.stringify(up.map(u => Object.keys(u[1]))))
  let renews = 0; setup.tunnel.renew = () => { renews++ }; webapp.waitForName = async () => false
  for (let i = 1; i <= 4; i++) { setup.tunnel.set('on', { url: `https://dead-${i}.trycloudflare.com` }); await new Promise(resolve => setTimeout(resolve, 50)) }
  check('a name never registered: a new tunnel instead of that address, 3 times at most', renews === 3 && up.length === 3, `${renews} ${up.length}`)
  up.pop()
  setup.tunnel.set('off', { url: null })
  await new Promise(resolve => setTimeout(resolve, 50))
  check('the tunnel off: that goes up too', up.length === 3 && up[2][1].off === true)
  setup.webappCommand('off')
  check('!webapp off: no link', setup.appLink() === null && !web.app)

  fs.rmSync(tmp, { recursive: true, force: true })
  process.exit(done() ? 1 : 0)
})().catch(err => { console.error(err); process.exit(1) })
