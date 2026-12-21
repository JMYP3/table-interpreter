// Checks of the pure logic: building turns from tokens, reading replies.
import assert from 'node:assert/strict'
import { TurnBuilder } from '../src/turns.js'

function tokens(words, { speaker = '1', language = 'fr', start = 0, conf = 0.95, step = 300 } = {}) {
  return words.map((text, i) => ({
    text: i === 0 && start === 0 ? text : ` ${text}`, is_final: true, speaker, language, confidence: conf,
    start_ms: start + i * step, end_ms: start + i * step + 250,
  }))
}

{
  const turns = []
  const b = new TurnBuilder({ onTurn: (t) => turns.push(t) })
  b.addResult({ tokens: [...tokens(['Il', 'a', 'changé', 'de', 'boîte.']), ...tokens(['Ah', 'ouais'], { speaker: '2', start: 1600 })] })
  b.endpoint()
  assert.equal(turns.length, 2)
  assert.equal(turns[0].text, 'Il a changé de boîte.')
  assert.equal(turns[0].kind, 'speech')
  assert.equal(turns[0].endMs, 4 * 300 + 250)
  assert.equal(turns[1].kind, 'filler')
  assert.deepEqual(turns.map((t) => t.id), [1, 2])
}
{
  // Sub-word tokens join into words; a low-confidence piece marks the whole word.
  const turns = []
  const b = new TurnBuilder({ onTurn: (t) => turns.push(t) })
  b.addResult({ tokens: [
    { text: 'Elle', is_final: true, speaker: '1', language: 'fr', confidence: 0.9, start_ms: 0, end_ms: 200 },
    { text: ' est', is_final: true, speaker: '1', language: 'fr', confidence: 0.9, start_ms: 200, end_ms: 400 },
    { text: ' en', is_final: true, speaker: '1', language: 'fr', confidence: 0.9, start_ms: 400, end_ms: 500 },
    { text: ' pla', is_final: true, speaker: '1', language: 'fr', confidence: 0.9, start_ms: 500, end_ms: 600 },
    { text: 'ce.', is_final: true, speaker: '1', language: 'fr', confidence: 0.4, start_ms: 600, end_ms: 700 },
    { text: ' Au', is_final: false, speaker: '1', language: 'fr', confidence: 0.5 },
  ] })
  assert.equal(turns.length, 0, 'a sentence end alone does not close the turn until the next word arrives')
  b.addResult({ tokens: tokens(['Au', 'fait'], { start: 900 }) })
  assert.equal(turns.length, 1)
  assert.equal(turns[0].text, 'Elle est en place.')
  assert.equal(turns[0].marked, 'Elle est en place(?).')
  b.flush()
  assert.equal(turns[1].text, 'Au fait')
}
{
  // A pause in real time closes the turn; English is kept apart; short sentences are not split off.
  const turns = []
  const b = new TurnBuilder({ onTurn: (t) => turns.push(t) })
  b.addResult({ tokens: tokens(['Oui.', 'Je', 'viens', 'demain']) }, 1000)
  b.tick(2000)
  assert.equal(turns.length, 0)
  b.tick(2600)
  assert.equal(turns.length, 1)
  assert.equal(turns[0].text, 'Oui. Je viens demain')
  assert.equal(turns[0].closedBy, 'pause')
  b.addResult({ tokens: tokens(['Can', 'you', 'pass', 'the', 'salt'], { language: 'en', start: 5000 }) }, 6000)
  b.endpoint()
  assert.equal(turns[1].kind, 'own')
  b.addResult({ tokens: tokens(Array.from({ length: 45 }, (_, i) => `mot${i}`), { start: 9000 }) }, 9000)
  b.flush()
  assert.equal(turns[2].words.length, 40, 'a long turn is cut')
  assert.equal(turns[3].words.length, 5)
}

// parseReply needs the Claude SDK import to resolve, so it is tested through the bundle in run.mjs.
// --- one-to-one -------------------------------------------------------------
{
  // The voice labels are ignored: one French sentence split across two labels stays whole.
  const turns = []
  const b = new TurnBuilder({ onTurn: (t) => turns.push(t), options: { oneVoice: true } })
  b.addResult({ tokens: [
    ...tokens(['Il', 'a', 'changé']),
    ...tokens(['de', 'boîte.'], { speaker: '2', start: 900 }),
    ...tokens(['Which', 'company?'], { speaker: '3', language: 'en', start: 2000 }),
    ...tokens(['Ouais.'], { speaker: '2', start: 3200 }),
  ] })
  b.endpoint()
  assert.deepEqual(turns.map((t) => [t.speaker, t.kind, t.text]), [
    ['1', 'speech', 'Il a changé de boîte.'],
    ['you', 'own', 'Which company?'],
    ['1', 'speech', 'Ouais.'],
  ])
  // Around a table, the same "Ouais." is left out as filler, and the labels are kept.
  const table = []
  const c = new TurnBuilder({ onTurn: (t) => table.push(t) })
  c.addResult({ tokens: [...tokens(['Il', 'a', 'changé']), ...tokens(['Ouais.'], { speaker: '2', start: 900 })] })
  c.endpoint()
  assert.deepEqual(table.map((t) => [t.speaker, t.kind]), [['1', 'speech'], ['2', 'filler']])
}

// --- glossary ---------------------------------------------------------------
{
  const { defaults, clean, upsert, restore, sonioxContext, listenerNotes } = await import('../src/glossary.js')
  const base = { general: [{ key: 'setting', value: 'A meal' }], terms: ['boîte', 'relou', 'fric'] }
  let list = defaults(base)
  assert.equal(listenerNotes(list, 0), '', 'nothing is added to the instructions until the listener adds something')
  list = upsert(list, { fr: ' Muriel ', en: '' })
  list = upsert(list, { fr: 'Relou', en: 'annoying\n(really)' })
  assert.deepEqual(list.map((e) => e.fr), ['Relou', 'Muriel', 'boîte', 'fric'], 'newest first, repeats replaced whatever the capitals')
  assert.equal(list[0].en, 'annoying (really)')
  assert.deepEqual(sonioxContext(base, list).terms, ['Relou', 'Muriel', 'boîte', 'fric'])
  const notes = listenerNotes(list, 5)
  assert.match(notes, /About 5 people/)
  assert.match(listenerNotes(defaults(base), 1), /one-to-one conversation/)
  assert.doesNotMatch(listenerNotes(defaults(base), 1), /About 1 people/)
  assert.match(notes, /  - Relou: annoying \(really\)\n  - Muriel\n$/)
  assert.doesNotMatch(notes, /fric/)
  // Editing a built-in entry to add a meaning keeps it built-in; renaming it does not.
  const at = list.findIndex((e) => e.fr === 'fric')
  const edited = upsert(list, { fr: 'fric', en: 'money' }, at)
  assert.deepEqual(edited[0], { fr: 'fric', en: 'money', builtin: true })
  assert.equal(edited.length, 4)
  // Removing a built-in and restoring brings it back without touching the rest.
  const without = list.filter((e) => e.fr !== 'boîte')
  assert.deepEqual(restore(without, base).map((e) => e.fr), ['Relou', 'Muriel', 'fric', 'boîte'])
  assert.equal(clean([{ fr: '' }, { fr: 'a' }, { fr: 'A' }, null]).length, 1)

  // Who is at the table: told to Soniox and to the interpreter.
  const { parseNames, participants } = await import('../src/glossary.js')
  assert.deepEqual(parseNames(' Muriel, Jean-Paul et Luc ;muriel\nAnne & Guy and  Zoé '), ['Muriel', 'Jean-Paul', 'Luc', 'Anne', 'Guy', 'Zoé'])
  assert.deepEqual(parseNames(''), [])
  assert.equal(parseNames('a,b,c,d,e,f,g,h,i,j,k,l,m,n').length, 12)
  assert.equal(participants(0), '')
  assert.equal(participants(4), '4 French speakers. One English speaker also takes part now and then.')
  assert.equal(participants(4, ['Muriel', 'Luc']), '4 French speakers, among them Muriel and Luc. One English speaker also takes part now and then.')
  assert.equal(participants(2, ['Muriel', 'Luc']), '2 French speakers: Muriel and Luc. One English speaker also takes part now and then.')
  assert.equal(participants(0, ['Muriel']), 'The French speakers include Muriel. One English speaker also takes part now and then.')
  assert.equal(participants(1, ['Muriel', 'Luc']), 'One French speaker (Muriel) and one English speaker.')
  assert.deepEqual(sonioxContext(base, list).general, base.general, 'nothing is added when nothing is known')
  const told = sonioxContext(base, list, { people: 3, names: ['muriel', 'Luc'] })
  assert.deepEqual(told.general, [{ key: 'setting', value: 'A meal' }, { key: 'participants', value: '3 French speakers, among them muriel and Luc. One English speaker also takes part now and then.' }])
  assert.deepEqual(told.terms, ['Luc', 'Relou', 'Muriel', 'boîte', 'fric'], 'names are listened out for, without repeating a glossary entry')
  assert.equal(base.general.length, 1, 'the built-in context is not changed')
  assert.match(sonioxContext(base, list, { people: 1 }).general[0].value, /^Two people in conversation/)
  assert.match(listenerNotes(defaults(base), 4, ['Muriel', 'Luc']), /- The people at the table include Muriel and Luc\. These are names: keep them as they are\.\n- About 4 people/)
  assert.match(listenerNotes(defaults(base), 1, ['Muriel', 'Luc']), /- The person speaking French is Muriel\. /)
}

// --- without end-of-speech signals ------------------------------------------
{
  // With "favour telling voices apart", Soniox sends no end-of-speech signal.
  // Turns are still closed: by a new voice, a finished sentence, a gap, or a pause.
  const turns = []
  const b = new TurnBuilder({ onTurn: (t) => turns.push(t) })
  b.addResult({ tokens: tokens(['Il', 'a', 'changé', 'de', 'boîte.']) }, 1000)
  b.addResult({ tokens: tokens(['Elle', 'arrive', 'demain'], { start: 1700 }) }, 2000)
  assert.deepEqual(turns.map((t) => [t.text, t.closedBy]), [['Il a changé de boîte.', 'boundary']])
  b.addResult({ tokens: tokens(['Ah', 'bon', 'vraiment'], { speaker: '2', start: 2700 }) }, 3000)
  assert.equal(turns[1].text, 'Elle arrive demain')
  b.tick(3500)
  assert.equal(turns.length, 2, 'a short pause does not close the turn')
  b.tick(4600)
  assert.deepEqual([turns[2].text, turns[2].closedBy, turns[2].speaker], ['Ah bon vraiment', 'pause', '2'])
}

// --- taking back turns that are waiting --------------------------------------
{
  const { Interpreter } = await import('../src/interpreter.js')
  const interpreter = new Interpreter({ apiKey: 'test', model: 'claude-haiku-5-5', system: '', prices: {}, onTurn() {}, onUsage() {}, onLog() {} })
  interpreter.busy = true   // as if a request were under way, so pushed turns wait
  for (const [id, speaker] of [[1, '1'], [2, '3'], [3, '1'], [4, '3']]) interpreter.push({ id, speaker, marked: 'x' })
  assert.deepEqual(interpreter.drop((turn) => turn.speaker === '3').map((turn) => turn.id), [2, 4])
  assert.deepEqual(interpreter.queue.map((turn) => turn.id), [1, 3])
}

// --- microphone boost -------------------------------------------------------
{
  const { makeLimiter } = await import('../src/pcm-source.js')
  const wave = (amplitude, n = 16000) => Array.from({ length: n }, (_, i) => amplitude * Math.sin((2 * Math.PI * 220 * i) / 16000))
  const peak = (xs) => xs.reduce((m, x) => Math.max(m, Math.abs(x)), 0)
  // Quiet audio passes through untouched.
  const quiet = makeLimiter(16000)
  assert.deepEqual(wave(0.2).map(quiet), wave(0.2))
  // Audio boosted eight times is held under the ceiling instead of clipping.
  const loud = makeLimiter(16000)
  assert.ok(peak(wave(0.5 * 8).map(loud)) <= 0.9 + 1e-9)
  // After a loud burst, quiet audio is back to full size within about a second.
  const mixed = makeLimiter(16000)
  wave(4, 1600).map(mixed)
  const after = wave(0.2, 16000).map(mixed)
  assert.ok(peak(after.slice(-1600)) > 0.199)
}

console.log('unit checks passed')
