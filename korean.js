// Korean particles that follow the word: 이/가, 을/를, 은/는, (으)로 (a final consonant on the last Hangul syllable or not).
// The last Hangul syllable counts, so "좀비 (3)" and "다이아몬드 곡괭이 x2" get the particle of 비 / 이.
// A word with no Hangul at all gets the vowel form (가 / 를 / 는).
const hangulLast = w => { const m = /([가-힣])[^가-힣]*$/.exec(String(w)); return m ? m[1].charCodeAt(0) - 0xac00 : -1 }
const hasFinal = w => { const c = hangulLast(w); return c >= 0 && c % 28 !== 0 }
const withI = w => `${w}${hasFinal(w) ? '이' : '가'}`
const withEul = w => `${w}${hasFinal(w) ? '을' : '를'}`
const withEun = w => `${w}${hasFinal(w) ? '은' : '는'}`
const withRo = w => `${w}${hasFinal(w) && hangulLast(w) % 28 !== 8 ? '으로' : '로'}` // (ㄹ takes 로: '마을로')


// an on/off word from a command: true, false, or null (neither)
const onoff = v => (/^(on|켬|켜|true|1)$/i.test(v) ? true : /^(off|끔|꺼|false|0)$/i.test(v) ? false : null)

module.exports = { withI, withEul, withEun, withRo, onoff }
