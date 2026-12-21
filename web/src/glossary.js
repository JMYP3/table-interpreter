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

// Names typed as "Marie, Paul et Luc": split, tidied, no repeats, at most 12.
export function parseNames(text) {
  const seen = new Set()
  const out = []
  for (const part of String(text ?? '').split(/[,;\n]|\s+(?:and|et)\s+|\s*&\s*/i)) {
    const name = tidy(part, 30)
    const key = name.toLowerCase()
    if (!name || seen.has(key)) continue
    seen.add(key)
    out.push(name)
    if (out.length >= 12) break
  }
  return out
}

function listOf(names) {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

// Who is taking part, in a sentence, or '' when nothing is known.
export function participants(people, names = []) {
  if (people === 1) {
    return `One French speaker${names.length ? ` (${names[0]})` : ''} and one English speaker.`
  }
  const english = 'One English speaker also takes part now and then.'
  if (people && names.length) {
    const who = names.length >= people ? `: ${listOf(names)}` : `, among them ${listOf(names)}`
    return `${people} French speakers${who}. ${english}`
  }
  if (people) return `${people} French speakers. ${english}`
  if (names.length) return `The French speakers include ${listOf(names)}. ${english}`
  return ''
}

// What Soniox is told before it starts listening: the setting, who is there,
// and the words and names to listen out for.
export function sonioxContext(base, list, table = {}) {
  const people = table.people || 0
  const names = table.names || []
  const general = base.general.map((entry) => (
    people === 1 && entry.key === 'setting'
      ? { key: 'setting', value: 'Two people in conversation. One speaks informal French, the other speaks English.' }
      : { ...entry }
  ))
  const who = participants(people, names)
  if (who) general.push({ key: 'participants', value: who })
  const terms = list.map((entry) => entry.fr)
  const known = new Set(terms.map((term) => term.toLowerCase()))
  return { general, terms: [...names.filter((name) => !known.has(name.toLowerCase())), ...terms] }
}

// Text added to the end of the interpreter's instructions. Empty when there is
// nothing to say, so the instructions stay exactly as tested.
export function listenerNotes(list, people, names = []) {
  const lines = []
  if (names.length) {
    lines.push(`- ${people === 1 ? 'The person speaking French is' : 'The people at the table include'} ${listOf(people === 1 ? names.slice(0, 1) : names)}. These are names: keep them as they are.`)
  }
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
