// !mine: lava pouring in on the bot (out of it first, back once it's dry) and food fetched on a supply trip. In
// test/mine-test.js, a file of its own so they run at once. Run: node test/mine-lava-test.js
process.env.MINE_SCENE = 'lava'
require('./mine-test')
