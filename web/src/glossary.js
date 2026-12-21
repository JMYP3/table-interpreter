// The listener's glossary: words, names and slang to listen out for, each with
// an optional meaning. The French side goes to Soniox so the words are heard;
// the listener's own entries and any meanings go to the interpreter as notes.

const MAX_ENTRIES = 250
const tidy = (text, limit) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, limit)

export function defaults(base) {
  return base.terms.map((fr) => ({ fr, en: '', builtin: true }))
}

// Trims, drops blanks and repeats (the first one wins), and caps the list.
export function clean(list) {
  const seen = new Set()
  const out = []
  for (const item of Array.isArray(list) ? list : []) {
    const fr = tidy(item && item.fr, 60)
    const key = fr.toLowerCase()
    if (!fr || seen.has(key)) continue
    seen.add(key)
    out.push({ fr, en: tidy(item.en, 80), builtin: Boolean(item.builtin) })
    if (out.length >= MAX_ENTRIES) break
  }
  return out
}

// Adds an entry at the top, or replaces the one being edited.
export function upsert(list, entry, editing = null) {
  const next = [...list]
  const fresh = { fr: entry.fr, en: entry.en, builtin: false }
  if (editing !== null && next[editing]) {
    const old = next[editing]
    fresh.builtin = old.builtin && old.fr.toLowerCase() === tidy(entry.fr, 60).toLowerCase()
    next.splice(editing, 1)
  }
  return clean([fresh, ...next])
}

// Puts back any built-in entries that were removed, keeping everything else.
export function restore(list, base) {
  return clean([...list, ...defaults(base)])
}

export function sonioxContext(base, list) {
  return { general: base.general, terms: list.map((entry) => entry.fr) }
}

// Text added to the end of the interpreter's instructions. Empty when there is
// nothing to say, so the instructions stay exactly as tested.
export function listenerNotes(list, people) {
  const lines = []
  if (people === 1) {
    lines.push('- This is a one-to-one conversation: one person is speaking French with the listener, who speaks English. Every French turn is that person. Short answers such as yes or no are answers to the listener, so pass them on.')
  } else if (people) {
    lines.push(`- About ${people} people are speaking French at this table. The voice labels may merge two people into one, or split one person in two.`)
  }
  const own = list.filter((entry) => entry.en || !entry.builtin).slice(0, 120)
  if (own.length) {
    lines.push('- Words and names the listener has noted for this family. Use a note when it fits what is being said, and ignore it when the ordinary meaning is clearly intended:')
    for (const entry of own) lines.push(`  - ${entry.fr}${entry.en ? `: ${entry.en}` : ''}`)
  }
  return lines.length ? `\n\nThe listener's own notes:\n\n${lines.join('\n')}\n` : ''
}
