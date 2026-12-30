// !dig … 보관: stop, going on, a full storage chest, everything put away. The second scene of test/dig-area-test.js, a file of its
// own so both run at once. Run: node test/dig-keep-test.js
process.env.DIG_SCENE = 'keep'
require('./dig-area-test')
