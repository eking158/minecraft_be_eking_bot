// The config.json keys the web page may change: the manager's shared config.json (map tab) and a bot's own
// bots/<name>/config.json (each bot's settings). One list, so the two never drift apart.
// kind: 'bool', 'text' (trimmed, up to 64 characters) or [min, max] (a whole number in that range)
const CONFIG_KEYS = {
  friendGamertag: 'text', defaultFollow: 'text', followDistance: [1, 16], reconnectDelaySec: [5, 600], antiAfk: 'bool', greet: 'bool',
  timeAlerts: 'bool', lookAtPlayers: 'bool', lookRange: [1, 64], stayUseTp: 'bool', stayTpDistance: [4, 256]
}

// only the known keys, each turned into its kind; a missing (or null) value is left out; a number out of range throws
function cleanConfig (body) {
  const out = {}
  for (const [k, kind] of Object.entries(CONFIG_KEYS)) {
    const v = body?.[k]
    if (v === undefined || v === null) continue
    if (kind === 'bool') out[k] = !!v
    else if (kind === 'text') out[k] = String(v).trim().slice(0, 64)
    else { const n = Math.round(Number(v)); if (!Number.isFinite(n) || n < kind[0] || n > kind[1]) throw new Error(`${k} 는 ${kind[0]}~${kind[1]} 이어야 해요`); out[k] = n }
  }
  return out
}

module.exports = { CONFIG_KEYS, cleanConfig }
