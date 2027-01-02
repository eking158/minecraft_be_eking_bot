// !stock: the supply chests filled up with armour from the cheapest villagers, emeralds earned first when there are too few. A scene of
// test/trade-test.js, a file of its own so both run at once. Run: node test/trade-stock-test.js
process.env.TRADE_SCENE = 'stock'
require('./trade-test')
