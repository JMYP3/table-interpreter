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
console.log('unit checks passed')
