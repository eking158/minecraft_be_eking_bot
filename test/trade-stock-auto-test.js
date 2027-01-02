// The supply chests filled up by themselves: a supply trip finds one out of armour, the bot buys some and goes on with its work. A scene of
// test/trade-test.js, a file of its own so both run at once. Run: node test/trade-stock-auto-test.js
process.env.TRADE_SCENE = 'stock-auto'
require('./trade-test')
