// !dig fetches the shovel and the axe it lacks from the supply chests and breaks each block with the tool it takes; none there:
// on by hand. A scene of test/dig-area-test.js in a file of its own, so they run at once. Run: node test/dig-tools-test.js
process.env.DIG_SCENE = 'tools'
require('./dig-area-test')
