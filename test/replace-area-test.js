// !replace: only one block of the box changed, asking for the new one, stop and going on. The second scene of
// test/fill-area-test.js, a file of its own so both run at once. Run: node test/replace-area-test.js
process.env.FILL_SCENE = 'replace'
require('./fill-area-test')
