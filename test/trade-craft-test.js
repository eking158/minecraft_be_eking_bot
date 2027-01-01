// What a trade is short of, crafted from the materials in its chests: one step, several, with a crafting table, refused,
// stopped halfway. A scene of test/trade-test.js, a file of its own so both run at once. Run: node test/trade-craft-test.js
process.env.TRADE_SCENE = 'craft'
require('./trade-test')
