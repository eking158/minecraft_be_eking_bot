// What we can craft out of what the chests hold: the server's own recipes (crafting_data) and a plan for the trading
// round (tasks/trade.js). Pure, so tests load it directly.

const short = s => String(s || '').replace(/^minecraft:/, '').replace(/:0$/, '') // (live: 'minecraft:paper:0' in some recipes, its data value)
// shortcut: of the item tags only the planks are known (the server names a tag, not what is in it); add one here when a
// trade needs it. The crimson, warped and mangrove ones have recipes of their own
const TAGS = { planks: /^(?!crimson|warped|mangrove).+_planks$/ }

// crafting_data → Map: what it makes → [{ id, out: { name, count, netId }, w, big, cells, needs }]. cells: the grid, row by
// row, w wide: null or the names that will do; needs: [{ names, per }] the same ones added up; big: needs a crafting table
function readRecipes (p, nameOf) {
  const made = new Map(); const tagged = []
  for (const r of [...(p.shaped_recipes || []), ...(p.shapeless_recipes || [])]) {
    const o = r.output?.[0]; const name = o && short(nameOf(o.network_id))
    if (r.block !== 'crafting_table' || r.output.length !== 1 || !name || o.metadata || o.extra?.has_nbt || r.network_id == null) continue
    const n = r.input.length; const big = r.width ? r.width > 2 || r.height > 2 : n > 4
    const R = { id: r.network_id, out: { name, count: o.count, netId: o.network_id }, w: r.width || (big ? 3 : 2), big, cells: [], needs: [] }
    const ok = n > 0 && r.input.every(i => {
      if (i.type === 'invalid' || i.descriptor_type === 'empty') return R.cells.push(null)
      if (i.count !== 1 || (i.metadata && i.metadata !== 32767)) return false
      const names = i.descriptor_type === 'name' ? [short(i.name)] : i.descriptor_type === 'item_tag' && TAGS[short(i.tag)] ? { tag: short(i.tag) } : null
      return names && R.cells.push(names)
    })
    if (!ok) continue
    if (R.cells.some(c => c?.tag)) tagged.push(R)
    made.set(name, [...(made.get(name) || []), R])
  }
  for (const R of tagged) R.cells = R.cells.map(c => c?.tag ? [...made.keys()].filter(k => TAGS[c.tag].test(k)) : c)
  for (const L of made.values()) {
    for (const R of L) {
      const by = new Map(); for (const c of R.cells) if (c) by.set(c.join(), { names: c, per: (by.get(c.join())?.per || 0) + 1 })
      R.needs = [...by.values()]
    }
  }
  return made
}

const DEPTH = 3 // (crafts in a row: log → planks → stick → tripwire hook)
const add = (o, k, n) => { o[k] = (o[k] || 0) + n }

// goods: [{ give, n, from: [chest…] }] what is short, how many, the chests to look in; left: Map chest → { item: count };
// spare: { item: count } materials in our bag already (a round that was cut short); slots: bag slots free for it, keep: of those, how many
// to leave empty once all is made;
// table: a crafting table to use; stackOf(name). → { steps: [{ recipe, cells: [name | null], times }] in order,
// take: Map chest → { item: count }, made: { give: count } }: as much as there is material and room for, no more than n
function planCrafts (recipes, { goods, left, spare = {}, slots, keep = 0, table, stackOf }) {
  let S = { left, pool: { ...spare }, take: new Map(), steps: [] }
  const copy = S => ({ left: new Map([...S.left].map(([k, v]) => [k, { ...v }])), pool: { ...S.pool }, take: new Map([...S.take].map(([k, v]) => [k, { ...v }])), steps: [...S.steps] })
  const inStock = (S, item, from) => (S.pool[item] || 0) + from.reduce((n, c) => n + (S.left.get(c)?.[item] || 0), 0)
  // n of item for a craft, out of the bag, the chests, or made itself (from one kind of thing only: wool isn't dyed twice)
  function get (S, item, n, from, path) {
    const k = Math.min(n, S.pool[item] || 0); if (k) { S.pool[item] -= k; n -= k }
    for (const c of from) { const k = Math.min(n, S.left.get(c)?.[item] || 0); if (!k) continue; S.left.get(c)[item] -= k; n -= k; if (!S.take.has(c)) S.take.set(c, {}); add(S.take.get(c), item, k) }
    if (!n) return S
    if (path.length >= DEPTH || path.includes(item)) return null
    for (const r of recipes.get(item) || []) {
      if (r.needs.length !== 1) continue
      const t = Math.ceil(n / r.out.count); const T = craft(S, r, t, from, [...path, item])
      if (T) { add(T.pool, item, t * r.out.count - n); return T }
    }
    return null
  }
  // recipe r, t times: how things are afterwards, or null (S itself stays as it was)
  function craft (S, r, t, from, path) {
    if (r.big && !table) return null
    const pick = new Map(); let T = copy(S)
    for (const { names, per } of r.needs) {
      let U = null
      for (const name of [...names].sort((a, b) => inStock(T, b, from) - inStock(T, a, from))) { U = get(copy(T), name, per * t, from, path); if (U) { pick.set(names.join(), name); break } }
      if (!U) return null
      T = U
    }
    T.steps.push({ recipe: r, cells: r.cells.map(c => c && pick.get(c.join())), times: t })
    return T
  }
  // does the bag have room all along: everything out of the chests at the start, then each time a step begins another
  // stack of what it makes, with the materials for the rest of it still there
  function fits (S) {
    const bag = { ...spare }; const cap = {}
    for (const o of S.take.values()) for (const i in o) add(bag, i, o[i])
    const used = () => Object.entries(bag).reduce((a, [i, n]) => a + Math.ceil(n / (cap[i] || stackOf(i))), 0)
    if (used() > slots) return false
    return S.steps.every(({ recipe: { out }, cells, times }) => {
      const per = Math.floor(stackOf(out.name) / out.count) || 1; cap[out.name] = per * out.count // (9 at a time: 63 to a stack)
      for (let i = 0; i < times; i += per) {
        const k = Math.min(per, times - i); add(bag, out.name, k * out.count)
        if (used() > slots) return false
        for (const c of cells) if (c) bag[c] -= k
      }
      return true
    }) && used() <= slots - keep
  }
  const made = {}
  for (const { give, n, from } of goods) {
    let need = n
    for (const r of recipes.get(give) || []) {
      for (let t = Math.ceil(need / r.out.count); t >= 1 && need > 0;) { // (all at once, else half as many, …)
        const T = craft(S, r, t, from, [give])
        if (!T || !fits(T)) { t = t >> 1; continue }
        S = T; need -= t * r.out.count; add(made, give, t * r.out.count); t = Math.min(t, Math.ceil(need / r.out.count))
      }
    }
  }
  return { steps: S.steps, take: S.take, made }
}

module.exports = { readRecipes, planCrafts }
