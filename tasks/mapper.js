// mapper: the bot's part of the whole-world map (worldmap.js) — every few seconds the chunk columns that changed are
// boiled down (top block + height of each of the 256 columns) and handed on: under the manager to the manager (one file
// per server world, shared by all the bots), on our own into our own file. A chunk is only sent again when its summary
// changed (a fingerprint of the last one sent is kept per chunk).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const path = require('path')
const { WorldMap, summarizeColumn, summarizeSlice, handleRequest } = require('../worldmap')
const { isAirLike } = require('../world')

// (kept for the whole process: install() runs again on every reconnect)
const MAP_DIR = () => process.env.BOT_MAP_DIR || path.join(__dirname, '..', 'worldmaps') // (tests: their own folder)
const PER_TICK = 100 // chunk columns looked at per tick, the nearest first (a few ms; the rest next time)
const sentSig = new Map() // "d:cx,cz" → fingerprint of what we last sent
let pending = []; let lastFlush = Date.now(); let lastKey = null; let lastSave = Date.now()
const stores = new Map() // (on our own) world key → WorldMap
const saveAll = () => { for (const m of stores.values()) try { m.save() } catch {} }
process.once('exit', saveAll) // (on our own: what's not saved yet)

module.exports = function install (bot) {
  const fnv = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) } return h >>> 0 }
  const worldName = () => [bot.shared.host, bot.shared.world].filter(Boolean).join(' · ')
  function storeFor (key) {
    let m = stores.get(key)
    if (!m) { m = WorldMap.load(key, MAP_DIR(), worldName()); stores.set(key, m) }
    return m
  }
  // every 2s (bot.js's tick table). A new place (~400 columns) used to take a minute to show (asked for 2026-12-22:
  // 48 every 5s, in the order they came, sent every 10s): now the ones round the bot first, sent at once
  function mapTick () {
    const w = bot.state.world; const key = bot.shared.worldKey
    if (!w || !bot.state.spawned || !key) return
    if (key !== lastKey) { sentSig.clear(); pending = []; lastKey = key }
    const me = bot.state.me.pos; const mx = me ? Math.floor(me.x) >> 4 : 0; const mz = me ? Math.floor(me.z) >> 4 : 0
    const dirty = []
    for (const [k, col] of w.columns) if (col.mapSeen !== col.mapRev) { const [cx, cz] = k.split(',').map(Number); dirty.push({ k, col, cx, cz, d: Math.max(Math.abs(cx - mx), Math.abs(cz - mz)) }) }
    dirty.sort((a, b) => a.d - b.d)
    for (const { col, cx, cz } of dirty.slice(0, PER_TICK)) {
      col.mapSeen = col.mapRev
      // (in the nether also the road layer: the land cut at the road's height)
      for (const summarize of w.dimension === 'nether' ? [summarizeColumn, summarizeSlice] : [summarizeColumn]) {
        let rec = null
        try { rec = summarize(w, cx, cz, isAirLike) } catch { continue }
        if (!rec) continue
        const ck = `${rec.d}:${cx},${cz}`; const sig = fnv(rec.p.join('|') + rec.b)
        if (sentSig.get(ck) === sig) continue
        sentSig.set(ck, sig); pending.push(rec)
      }
    }
    const now = Date.now()
    if (pending.length || now - lastFlush > 30000) flush()
    if (!bot.MANAGED && now - lastSave > 60000) { lastSave = now; for (const m of stores.values()) m.saveLater().catch(err => bot.log('warn', `전체 지도 저장 실패: ${err.message}`)) } // (the 50ms tick mustn't stop)
  }
  function flush () {
    lastFlush = Date.now()
    const key = bot.shared.worldKey; const me = bot.state.me.pos
    const pos = me ? { x: Math.round(me.x), z: Math.round(me.z), dim: bot.state.world?.dimension || 'overworld' } : null
    if (bot.MANAGED) bot.ipcSend({ t: 'worldmap', worldKey: key, name: worldName(), pos, records: pending })
    else if (key) { const m = storeFor(key); for (const r of pending) m.merge(r) }
    pending = []
  }
  const saveWorldMaps = saveAll
  // (on our own) the page's requests: …/api/worldmap/meta, …/tile
  function worldMapRequest (url, res) {
    const key = bot.shared.worldKey
    if (key) storeFor(key)
    const me = bot.state.me.pos
    const bots = me && key ? [{ name: bot.myName(), worldKey: key, x: Math.round(me.x), z: Math.round(me.z), dim: bot.state.world?.dimension || 'overworld' }] : []
    handleRequest(url, res, { maps: stores, current: key, extra: { bots } })
  }

  return { mapTick, worldMapRequest }
}
