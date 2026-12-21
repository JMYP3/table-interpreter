// Turns the stream of recognised word pieces into turns worth interpreting.
//
// Soniox sends sub-word tokens. Tokens marked final arrive once and never
// change; the rest are a preview that is replaced by the next message. A turn
// is closed when the speaker or language changes, at a sentence end once the
// turn has a few words, after a pause, when it gets long, or when Soniox
// signals that the speaker has stopped.

const FILLERS = new Set([
  'euh', 'heu', 'hm', 'hmm', 'hum', 'mh', 'mm', 'mmh', 'ben', 'bah', 'hein', 'ah', 'oh', 'eh', 'ouais',
  'ouai', 'mouais', 'bon', 'bof', 'pff', 'hop', 'oups',
])

// In a one-to-one conversation only these are noise; "ouais" or "bon" may be an
// answer to the listener.
const HESITATIONS = new Set(['euh', 'heu', 'hm', 'hmm', 'hum', 'mh', 'mm', 'mmh', 'pff'])

export const DEFAULTS = {
  oneVoice: false,      // one French speaker and the listener: ignore the voice labels
  lowConfidence: 0.6,   // words below this are marked as not clearly heard
  sentenceMinWords: 4,  // a sentence end closes the turn once it has this many words
  maxWords: 40,         // a turn this long is closed at the next word
  gapMs: 1500,          // silence inside the audio that closes a turn
  idleMs: 1500,         // real time without new final words that closes a turn
}

function bareWord(text) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}'-]/gu, '')
}

export class TurnBuilder {
  constructor({ onTurn, onPreview, options = {} }) {
    this.onTurn = onTurn
    this.onPreview = onPreview || (() => {})
    this.o = { ...DEFAULTS, ...options }
    this.nextId = 1
    this.current = null
    this.lastFinalAt = 0
  }

  // One message from Soniox.
  addResult(result, now = Date.now()) {
    let preview = ''
    for (const token of result.tokens) {
      if (!token.text) continue
      if (token.is_final) {
        this.addFinal(token)
        this.lastFinalAt = now
      } else {
        preview += token.text
      }
    }
    this.onPreview({
      current: this.current ? this.textOf(this.current) : '',
      preview: preview.trim(),
      speaker: this.current ? this.current.speaker : null,
    })
  }

  addFinal(token) {
    const language = token.language || ''
    let turn = this.current
    // One-to-one: the voice is decided by the language, not by Soniox's labels,
    // which sometimes split one person in two.
    const speaker = this.o.oneVoice
      ? (language ? (language === 'en' ? 'you' : '1') : (turn ? turn.speaker : '1'))
      : (token.speaker == null ? '?' : String(token.speaker))
    // A new voice always starts a new word, even if the piece has no leading space.
    const startsWord = /^\s/.test(token.text) || !turn || turn.words.length === 0 || speaker !== turn.speaker

    if (turn && startsWord) {
      const last = turn.words[turn.words.length - 1]
      const gap = token.start_ms != null && last && last.end != null ? token.start_ms - last.end : 0
      const sentenceEnd = last && /[.?!…]["»)]?$/.test(last.text)
      if (
        speaker !== turn.speaker
        || (language && turn.language && language !== turn.language)
        || gap > this.o.gapMs
        || (sentenceEnd && turn.words.length >= this.o.sentenceMinWords)
        || turn.words.length >= this.o.maxWords
      ) {
        this.close('boundary')
        turn = null
      }
    }

    if (!turn) {
      turn = this.current = { speaker, language, words: [] }
    }
    const piece = token.text
    if (startsWord || turn.words.length === 0) {
      const text = piece.trim()
      if (!text) return
      turn.words.push({ text, conf: token.confidence ?? 1, start: token.start_ms, end: token.end_ms })
    } else {
      const word = turn.words[turn.words.length - 1]
      word.text += piece
      word.conf = Math.min(word.conf, token.confidence ?? 1)
      if (token.end_ms != null) word.end = token.end_ms
    }
  }

  // Soniox says the speaker has stopped.
  endpoint() {
    this.close('endpoint')
  }

  // Call regularly. Closes a turn that has had no new words for a while.
  tick(now = Date.now()) {
    if (this.current && now - this.lastFinalAt > this.o.idleMs) this.close('pause')
  }

  flush() {
    this.close('end')
  }

  textOf(turn) {
    return turn.words.map((w) => w.text).join(' ')
  }

  close(reason) {
    const turn = this.current
    this.current = null
    if (!turn || turn.words.length === 0) return
    const words = turn.words
    const bare = words.map((w) => bareWord(w.text)).filter(Boolean)
    if (bare.length === 0) return
    const marked = words
      .map((w) => (w.conf < this.o.lowConfidence ? w.text.replace(/([.,?!…;:]*)$/, '(?)$1') : w.text))
      .join(' ')
    const out = {
      id: this.nextId++,
      speaker: turn.speaker,
      language: turn.language,
      text: this.textOf(turn),
      marked,
      words,
      startMs: words[0].start ?? null,
      endMs: words[words.length - 1].end ?? null,
      closedBy: reason,
      // 'filler' turns are shown but not sent for interpreting. English is
      // assumed to be the wearer speaking.
      kind: turn.language === 'en' ? 'own'
        : bare.every((w) => (this.o.oneVoice ? HESITATIONS : FILLERS).has(w)) ? 'filler' : 'speech',
    }
    this.onTurn(out)
  }
}
