// Test page: microphone or recording -> Soniox (French words, live) -> turns
// -> Claude (what was meant, in English) -> screen and, optionally, speech.
// Shows the delay and the running cost. Everything runs in this browser; the
// keys are stored here and sent only to Soniox and Anthropic.

import { SonioxClient } from '@soniox/client'
import systemPrompt from '../../prompts/interpreter.md'
import glossary from '../../glossary/transcription_context.json'
import prices from '../../costs/prices.json'
import { PcmSource, SAMPLE_RATE } from './pcm-source.js'
import { TurnBuilder } from './turns.js'
import { Interpreter, MODELS, PROVIDERS } from './interpreter.js'
import { defaults, clean, upsert, restore, sonioxContext, listenerNotes, parseNames } from './glossary.js'

const $ = (id) => document.getElementById(id)
const SAMPLE_BASE = 'https://huggingface.co/datasets/BrunoHays/ESLO/resolve/main/audio/'
const SONIOX_MODEL = 'stt-rt-v6'
const DEFAULT_MODEL = 'claude-sonnet-5-5'
const SPEAKER_COLOURS = 8   // and seats around the button
const KEY_FIELDS = ['sonioxKey', 'claudeKey', 'openaiKey']
// Settings that are read once, when Start is pressed.
const LOCKED_WHILE_LISTENING = ['sonioxKey', 'claudeKey', 'openaiKey', 'model', 'source', 'file', 'people', 'names', 'voiceFirst', 'speak', 'noise', 'mic']

const store = {
  get(key, fallback = '') {
    try { return localStorage.getItem(`ti.${key}`) ?? fallback } catch { return fallback }
  },
  set(key, value) {
    try { localStorage.setItem(`ti.${key}`, value) } catch { /* private mode: nothing is kept */ }
  },
  remove(key) {
    try { localStorage.removeItem(`ti.${key}`) } catch { /* nothing to do */ }
  },
}

// --- log and status ---------------------------------------------------------

const logLines = []
function log(message, level = 'info') {
  const time = new Date().toISOString().slice(11, 23)
  logLines.push(`${time} ${level.padEnd(5)} ${message}`)
  if (logLines.length > 600) logLines.splice(0, logLines.length - 600)
  const box = $('log')
  box.textContent = logLines.join('\n')
  box.scrollTop = box.scrollHeight
}

function setStatus(text, kind = '') {
  const el = $('status')
  el.textContent = text
  el.className = kind
  document.body.dataset.status = kind
}

// The dots around the button: an empty one for each person expected, filled in
// as Soniox tells voices apart (more are added if it finds more).
const seats = []
function ensureSeats(count) {
  while (seats.length < Math.min(count, 12)) {
    const dot = document.createElement('i')
    dot.style.setProperty('--c', `var(--s${seats.length % SPEAKER_COLOURS})`)
    $('seats').append(dot)
    seats.push(dot)
  }
  seats.forEach((dot, index) => dot.style.setProperty('--a', `${(360 / seats.length) * index}deg`))
}
function seatIndex(speaker) {
  const n = Number(speaker)
  return Number.isFinite(n) ? (((n - 1) % SPEAKER_COLOURS) + SPEAKER_COLOURS) % SPEAKER_COLOURS : 0
}
function showSpeaking(speaker) {
  const n = Number(speaker)
  const index = speaker != null && Number.isInteger(n) && n >= 1 ? Math.min(n, 12) - 1 : -1
  if (index >= 0) {
    ensureSeats(index + 1)
    seats[index].classList.add('heard')
  }
  seats.forEach((dot, at) => dot.classList.toggle('on', at === index))
}
function clearSeats() {
  seats.length = 0
  $('seats').textContent = ''
}
function setLevel(peak) {
  document.documentElement.style.setProperty('--level', Math.min(1, peak * 1.4).toFixed(2))
}
// Following the conversation. New lines scroll into view only while the reader
// is at the newest line; once they scroll back to read, the page stays put and
// a button offers the way back.
let follow = true
let unseen = 0
let latestEl = null
let autoUntil = 0
function atLatest() {
  if (!latestEl || !latestEl.isConnected) return true
  return latestEl.getBoundingClientRect().bottom <= document.querySelector('.dock').getBoundingClientRect().top + 48
}
function showPill() {
  const pill = $('latest')
  pill.hidden = follow || unseen === 0
  pill.textContent = `\u2193 ${unseen} new ${unseen === 1 ? 'line' : 'lines'}`
}
function setFollow(value) {
  if (value === follow) return
  follow = value
  if (follow) unseen = 0
  showPill()
}
function goToLatest() {
  follow = true
  unseen = 0
  showPill()
  if (latestEl && latestEl.isConnected) {
    autoUntil = Date.now() + 900
    latestEl.scrollIntoView({ block: 'end', behavior: 'smooth' })
  }
}
function reveal(entry) {
  const el = entry.el
  if (!el || el.offsetParent === null) return   // not shown in this view
  latestEl = el
  if (follow) {
    autoUntil = Date.now() + 900
    el.scrollIntoView({ block: 'end', behavior: 'smooth' })
  } else if (!entry.counted) {
    entry.counted = true
    unseen++
    showPill()
  }
}
// The first time a line has something to read.
function nowReadable(entry) {
  if (entry.readable || !session) return
  entry.readable = true
  const el = entry.el
  el.classList.add('shown')
  if (el.classList.contains('away')) return   // a hidden voice does not break up the others' lines
  if (session.lastVoice === entry.turn.speaker) el.classList.add('cont')
  session.lastVoice = entry.turn.speaker
  session.fresh.push(el)
  if (session.fresh.length > 2) session.fresh.shift().classList.add('dim')
  reveal(entry)
}

// A short message near the top, with an Undo where there is something to undo.
let toastTimer = null
function hideToast() {
  clearTimeout(toastTimer)
  $('toast').hidden = true
}
function toast(message, undo = null) {
  $('toastText').textContent = message
  $('toastUndo').hidden = !undo
  $('toastUndo').onclick = undo ? () => {
    hideToast()
    undo()
  } : null
  $('toast').hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(hideToast, 8000)
}

// Hiding a voice. A television, or someone at the next table, is given a voice
// number like anyone else. Hiding that voice takes its lines off the screen
// and stops sending them for interpreting. The numbers belong to one listening
// stream: if the stream has to start afresh, nothing is hidden any more.
const AWAY_TEXT = '(voice was hidden, not interpreted)'
const canHide = (speaker) => /^\d+$/.test(String(speaker))
function showAway(entry, away) {
  entry.el.classList.toggle('away', away)
  if (entry.hideEl) entry.hideEl.textContent = `${away ? 'show' : 'hide'} voice ${entry.turn.speaker}${away ? ' again' : ''}`
}
function notInterpreted(entry) {
  entry.state = 'away'
  entry.el.classList.remove('pending')
  entry.el.classList.add('skipped')
  entry.enEl.textContent = AWAY_TEXT
}
function showHidden() {
  const hidden = session ? [...session.hidden].sort((a, b) => Number(a) - Number(b)) : []
  seats.forEach((dot, index) => dot.classList.toggle('away', hidden.includes(String(index + 1))))
  $('hiddenBox').hidden = hidden.length === 0
  const list = $('hiddenList')
  list.textContent = ''
  for (const voice of hidden) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'small'
    button.textContent = `Show voice ${voice} again`
    button.addEventListener('click', () => setVoiceHidden(voice, false, true))
    list.append(button)
  }
}
function setVoiceHidden(speaker, hidden, quiet = false) {
  const current = session
  if (!current) return
  const voice = String(speaker)
  if (hidden) {
    current.hidden.add(voice)
    // Lines of this voice that are still waiting to be sent are taken back.
    for (const turn of current.interpreter.drop((waiting) => String(waiting.speaker) === voice)) {
      const entry = current.turns.get(turn.id)
      if (entry) notInterpreted(entry)
    }
  } else {
    current.hidden.delete(voice)
  }
  for (const entry of current.turns.values()) {
    if (entry.epoch === current.epoch && String(entry.turn.speaker) === voice) showAway(entry, hidden)
  }
  showHidden()
  updateStats()
  log(`voice ${voice} ${hidden ? 'hidden' : 'shown again'}`)
  if (!quiet) {
    toast(hidden ? `Voice ${voice} is hidden from now on.` : `Voice ${voice} is shown again.`,
      hidden ? () => setVoiceHidden(voice, false) : null)
  }
}

function clock(seconds) {
  const whole = Math.floor(seconds)
  return `${String(Math.floor(whole / 60)).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}`
}

// The name at the top: Le Gist, or one of the listener's own, kept on the device.
const APP_NAME = 'Le Gist'
function showName() {
  const name = store.get('appName').trim() || APP_NAME
  document.querySelector('.brand .name').textContent = name
  document.querySelector('.brand').classList.toggle('long', name.length > 18)
  document.title = name
  $('heroTitle').textContent = name
}

function openSettings(focusId) {
  const sheet = $('settings')
  if (!sheet.open) sheet.showModal()
  if (focusId) $(focusId).focus()
}

// --- glossary ---------------------------------------------------------------

let glossaryEntries = (() => {
  try {
    const saved = JSON.parse(store.get('glossary', 'null'))
    if (Array.isArray(saved)) return clean(saved)
  } catch { /* fall through to the built-in list */ }
  return defaults(glossary)
})()
let glossaryEditing = null
function saveGlossary(entries) {
  glossaryEntries = entries
  glossaryEditing = null
  store.set('glossary', JSON.stringify(entries))
  $('glossFr').value = ''
  $('glossEn').value = ''
  $('glossAdd').textContent = 'Add'
  renderGlossary()
}
function renderGlossary() {
  $('glossCount').textContent = String(glossaryEntries.length)
  const list = $('glossList')
  list.textContent = ''
  glossaryEntries.forEach((entry, index) => {
    const chip = document.createElement('span')
    chip.className = entry.en || !entry.builtin ? 'chip own' : 'chip'
    const text = document.createElement('button')
    text.type = 'button'
    text.append(entry.fr)
    if (entry.en) {
      const meaning = document.createElement('em')
      meaning.textContent = ` = ${entry.en}`
      text.append(meaning)
    }
    text.addEventListener('click', () => {
      glossaryEditing = index
      $('glossFr').value = entry.fr
      $('glossEn').value = entry.en
      $('glossAdd').textContent = 'Save'
      $('glossEn').focus()
    })
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'x'
    remove.textContent = '\u00d7'
    remove.setAttribute('aria-label', `Remove ${entry.fr}`)
    remove.addEventListener('click', () => saveGlossary(glossaryEntries.filter((_, at) => at !== index)))
    chip.append(text, remove)
    list.append(chip)
  })
}
function addGlossaryEntry() {
  const fr = $('glossFr').value.trim()
  if (!fr) {
    $('glossFr').focus()
    return
  }
  saveGlossary(upsert(glossaryEntries, { fr, en: $('glossEn').value }, glossaryEditing))
}

function banner(message) {
  const el = $('banner')
  el.textContent = message || ''
  el.classList.toggle('show', Boolean(message))
}

function pounds(usd) {
  const value = usd * prices.usd_to_gbp
  return value < 0.995 ? `${Math.round(value * 100)}p` : `£${value.toFixed(2)}`
}

function median(values) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

// --- flags ------------------------------------------------------------------

function readFlags() {
  try { return JSON.parse(store.get('flags', '[]')) } catch { return [] }
}
function writeFlags(flags) {
  store.set('flags', JSON.stringify(flags))
  $('flagCount').textContent = String(flags.length)
}

// --- sound settings ---------------------------------------------------------

// The microphone slider is in decibels: 0 is as it comes, +6 doubles it.
const micGain = () => 10 ** (Number($('micGain').value) / 20)
const volume = () => Number($('volume').value) / 100
function showSound() {
  const db = Number($('micGain').value)
  $('micGainValue').textContent = db === 0 ? 'normal' : `\u00d7${micGain().toFixed(1)}${db === 18 ? ' (max)' : ''}`
  $('volumeValue').textContent = `${$('volume').value}%`
}

// The microphone picker. Browsers only name the microphones once the page has
// been allowed to use one, and may give them new ids each visit, so the choice
// is remembered by name.
function listMics(labels, inUse) {
  const select = $('mic')
  const chosen = store.get('mic')
  const names = [...new Set([...(chosen ? [chosen] : []), ...labels])]
  select.textContent = ''
  for (const [value, text] of [['', 'Let the phone choose'], ...names.map((name) => [name, name])]) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = text
    select.append(option)
  }
  select.value = chosen
  if (inUse != null) $('micInUse').textContent = inUse ? `In use: ${inUse}.` : 'In use: the browser did not name the microphone.'
}
async function findMics() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices()
    const labels = devices.filter((d) => d.kind === 'audioinput' && d.label).map((d) => d.label)
    if (labels.length) {
      listMics(labels, null)
      $('micInUse').textContent = 'Press Start to see which one is in use.'
    }
  } catch { /* the list fills in after the first Start instead */ }
}

// --- speech -----------------------------------------------------------------

let speaking = 0
function primeSpeech() {
  // Phones only allow speech that was first started by a tap.
  try {
    const utterance = new SpeechSynthesisUtterance(' ')
    utterance.volume = 0
    speechSynthesis.speak(utterance)
  } catch { /* speech is optional */ }
}
function speak(text) {
  if (!('speechSynthesis' in window)) return
  if (speaking > 2) {
    speechSynthesis.cancel()   // fallen behind: drop what is queued and say the newest
    speaking = 0
  }
  const utterance = new SpeechSynthesisUtterance(text)
  utterance.lang = 'en-GB'
  utterance.rate = 1.1
  utterance.volume = volume()
  const voice = speechSynthesis.getVoices().find((v) => v.lang === 'en-GB') || null
  if (voice) utterance.voice = voice
  speaking++
  utterance.onend = utterance.onerror = () => { speaking = Math.max(0, speaking - 1) }
  speechSynthesis.speak(utterance)
}

// --- one listening session --------------------------------------------------

let session = null

function sonioxMessage(error) {
  const code = error && error.code
  if (error && error.name === 'NotAllowedError') return 'Microphone access was refused. Allow it for this page in the browser settings and try again.'
  if (error && error.name === 'NotFoundError') return 'No microphone was found.'
  if (code === 'auth_error') return 'Soniox did not accept the API key.'
  if (code === 'quota_exceeded') return 'The Soniox account has run out of credit or hit a limit.'
  if (code === 'network_error' || code === 'connection_error') return 'The connection to Soniox dropped. Check the internet connection.'
  return `Listening stopped: ${error && error.message ? error.message : error}`
}

function renderTurn(entry) {
  const { turn } = entry
  const el = document.createElement('div')
  el.className = `turn ${turn.kind}${turn.kind === 'speech' ? ' pending' : ''}`
  el.style.setProperty('--voice', `var(--s${seatIndex(turn.speaker)})`)
  el.dataset.voice = String(turn.speaker).slice(0, 2)

  const head = document.createElement('div')
  head.className = 'head'
  const who = document.createElement('span')
  who.className = 'who'
  who.textContent = turn.speaker === 'you' ? 'You (English)'
    : turn.kind === 'own' ? `Voice ${turn.speaker} (English)` : `Voice ${turn.speaker}`

  const en = document.createElement('div')
  en.className = 'en'
  en.tabIndex = 0
  en.textContent = turn.kind === 'filler' ? '(filler, not interpreted)' : turn.kind === 'own' ? '(English, not interpreted)' : '…'

  const fr = document.createElement('div')
  fr.className = 'fr'
  turn.words.forEach((word, index) => {
    const span = document.createElement('span')
    span.textContent = word.text
    if (word.conf < 0.6) span.className = 'unsure'
    fr.append(span)
    if (index < turn.words.length - 1) fr.append(' ')
  })

  const delay = document.createElement('span')
  delay.className = 'delay'
  head.append(who, delay)
  const foot = document.createElement('div')
  foot.className = 'foot'
  if (session && !session.oneVoice && canHide(turn.speaker)) {
    const hide = document.createElement('button')
    hide.type = 'button'
    hide.className = 'hide'
    hide.textContent = `hide voice ${turn.speaker}`
    hide.addEventListener('click', () => {
      if (!session) return
      if (entry.epoch !== session.epoch) {
        toast('The voices have been renumbered since this line. Tap a newer line instead.')
        return
      }
      setVoiceHidden(turn.speaker, !session.hidden.has(String(turn.speaker)))
    })
    foot.append(hide)
    entry.hideEl = hide
  }
  const flag = document.createElement('button')
  flag.type = 'button'
  flag.className = 'flag'
  flag.textContent = 'wrong?'
  foot.append(flag)

  const note = document.createElement('input')
  note.type = 'text'
  note.className = 'note'
  note.placeholder = 'What should it have been? (optional)'

  flag.addEventListener('click', () => {
    const flags = readFlags()
    const index = flags.findIndex((f) => f.key === entry.key)
    if (index >= 0) {
      flags.splice(index, 1)
      el.classList.remove('flagged')
      flag.textContent = 'wrong?'
    } else {
      flags.push({
        key: entry.key, at: new Date().toISOString(), french_heard: turn.text, french_sent: turn.marked,
        english_given: entry.english || '', state: entry.state, interpreter: session ? session.model : '', note: '',
      })
      el.classList.add('flagged', 'open')
      flag.textContent = 'flagged (tap to undo)'
      note.focus()
    }
    writeFlags(flags)
  })
  note.addEventListener('input', () => {
    const flags = readFlags()
    const found = flags.find((f) => f.key === entry.key)
    if (found) {
      found.note = note.value
      writeFlags(flags)
    }
  })

  el.append(head, en, fr, foot, note)
  entry.el = el
  entry.enEl = en
  entry.delayEl = delay
  const list = $('turns')
  list.append(el)
  if (follow) while (list.children.length > 400) list.firstChild.remove()
  reveal(entry)
}

function updateStats() {
  if (!session) return
  const seconds = session.source.secondsSent
  const sonioxUsd = (seconds / 3600) * prices.soniox_usd_per_audio_hour['stt-rt']
  const totals = session.interpreter.totals
  const usd = sonioxUsd + totals.usd
  $('statCost').textContent = pounds(usd)
  $('statEvening').textContent = seconds >= 60 ? `£${((usd / seconds) * 3 * 3600 * prices.usd_to_gbp).toFixed(2)}` : '-'
  const seen = totals.input + totals.cacheRead + totals.cacheWrite
  $('statReuse').textContent = totals.calls >= 3 && seen > 0 ? `${Math.round((100 * totals.cacheRead) / seen)}%` : '-'
  const typical = median(session.delays)
  $('statDelay').textContent = typical === null ? '-' : `${(typical / 1000).toFixed(1)} s`
  $('clock').textContent = clock(seconds)
  $('statVoices').textContent = session.oneVoice || session.voices.size === 0 ? ''
    : `Voices told apart so far: ${session.voices.size}`
      + `${session.people ? ` (you said ${session.people} people)` : ''}`
      + `${session.hidden.size ? `, ${session.hidden.size} hidden` : ''}.`
  document.body.classList.toggle('thinking', !session.finished && Boolean(session.interpreter.busy))
}

function onInterpreted(id, patch) {
  const entry = session && session.turns.get(id)
  if (!entry) return
  Object.assign(entry, patch)
  const el = entry.el
  if (patch.state === 'sent') return
  el.classList.remove('pending')
  if (patch.state === 'failed') {
    el.classList.add('failed')
    entry.enEl.textContent = '(could not be interpreted)'
    nowReadable(entry)
    return
  }
  if (patch.state === 'skipped') {
    el.classList.add('skipped')
    entry.enEl.textContent = '(nothing to pass on)'
    return
  }
  if (patch.english) {
    entry.enEl.textContent = patch.english
    if (!entry.arrived) {
      entry.arrived = true
      entry.enEl.classList.add('arrived')
    }
    nowReadable(entry)
    if (entry.shownAt == null && entry.spokenAt != null) {
      entry.shownAt = Date.now()
      const delay = entry.shownAt - entry.spokenAt
      if (delay > 0 && delay < 60000) {
        session.delays.push(delay)
        entry.delayEl.textContent = `${(delay / 1000).toFixed(1)} s`
      }
    }
  }
  if (patch.state === 'done' && patch.english && session.speak && !el.classList.contains('away')) speak(patch.english)
}

async function start() {
  const sonioxKey = $('sonioxKey').value.trim()
  const provider = PROVIDERS[MODELS[$('model').value].provider]
  const interpreterKey = $(provider.keyId).value.trim()
  if (!sonioxKey || !interpreterKey) {
    $('keysHint').textContent = `Enter the Soniox key and the ${provider.name} key, press Done, then Start.`
    openSettings(sonioxKey ? provider.keyId : 'sonioxKey')
    return
  }
  $('keysHint').textContent = ''
  const choice = $('source').value
  if (choice === 'file' && !$('file').files[0]) {
    banner('Choose an audio file in Settings first.')
    openSettings()
    return
  }
  banner('')
  const people = Number($('people').value) || 0
  const names = parseNames($('names').value)
  // In a one-to-one conversation the voice labels are not used, so there is nothing to favour.
  const voiceFirst = $('voiceFirst').checked && people !== 1
  store.set('people', $('people').value)
  store.set('sonioxKey', sonioxKey)
  store.set(provider.keyId, interpreterKey)
  store.set('model', $('model').value)
  store.set('speak', $('speak').checked ? '1' : '')

  // These have to happen inside the tap that pressed Start, or phones refuse them.
  const Ctx = window.AudioContext || window.webkitAudioContext
  const ctx = new Ctx()
  ctx.resume()
  if ($('speak').checked) primeSpeech()
  let media = null
  if (choice !== 'mic') {
    media = new Audio()
    media.preload = 'auto'
    let startAt = 0
    if (choice === 'file') {
      media.src = URL.createObjectURL($('file').files[0])
    } else {
      const [, id, offset] = choice.split(':')
      media.crossOrigin = 'anonymous'
      media.src = `${SAMPLE_BASE}${id}.mp4`
      startAt = Number(offset) || 0
    }
    if (startAt) media.addEventListener('loadedmetadata', () => { media.currentTime = startAt }, { once: true })
    media.play().then(() => media.pause()).catch(() => { /* only done to unlock playback */ })
    media.pause()
  }

  $('turns').textContent = ''
  $('preview').textContent = ''
  clearSeats()
  ensureSeats(people)
  hideToast()
  follow = true
  unseen = 0
  latestEl = null
  showPill()
  const model = $('model').value
  const interpreter = new Interpreter({
    apiKey: interpreterKey,
    model,
    system: systemPrompt + listenerNotes(glossaryEntries, people, names),
    prices: { ...prices.claude_usd_per_million_tokens, ...prices.openai_usd_per_million_tokens },
    onTurn: onInterpreted,
    onUsage: (totals, call) => {
      log(`${call.provider} ${call.model} turns=${call.turns} first-text=${call.firstTextAt ? call.firstTextAt - call.sentAt : '-'}ms `
        + `total=${call.doneAt - call.sentAt}ms in=${call.input} out=${call.output}${call.reasoning == null ? '' : ` (reasoning ${call.reasoning})`} `
        + `cache-read=${call.read} cache-write=${call.write} $${call.usd.toFixed(5)} stop=${call.stop}`)
      updateStats()
    },
    onLog: (message, level) => {
      log(message, level)
      if (level === 'error') banner(message)
    },
  })
  const source = new PcmSource({
    kind: choice === 'mic' ? 'mic' : 'media',
    ctx,
    media,
    gain: micGain(),
    volume: volume(),
    noiseReduction: $('noise').checked,
    preferredMic: $('mic').value,
    onMic: (label, labels) => listMics(labels, label),
    onLevel: setLevel,
    onInfo: (message) => log(message),
    onEnded: () => {
      log('the recording finished playing')
      stop()
    },
  })
  const builder = new TurnBuilder({
    options: { oneVoice: people === 1 },
    onTurn: (turn) => {
      const current = session
      if (!current) return
      const away = current.hidden.has(String(turn.speaker))
      const entry = {
        turn,
        key: `${current.id}-${turn.id}`,
        state: turn.kind,
        epoch: current.epoch,
        spokenAt: current.timeBase() != null && turn.endMs != null ? current.timeBase() + turn.endMs : null,
        closedAt: Date.now(),
      }
      current.turns.set(turn.id, entry)
      renderTurn(entry)
      if (away) {
        if (turn.kind === 'speech') notInterpreted(entry)
        showAway(entry, true)
      }
      showSpeaking(turn.speaker)
      if (!current.oneVoice && canHide(turn.speaker)) current.voices.add(String(turn.speaker))
      log(`turn ${turn.id} voice=${turn.speaker}${away ? ' (hidden)' : ''} lang=${turn.language || '?'} kind=${turn.kind} words=${turn.words.length} `
        + `closed-by=${turn.closedBy} heard-after=${entry.spokenAt ? entry.closedAt - entry.spokenAt : '-'}ms`)
      if (away) return   // a hidden voice is not sent for interpreting
      if (turn.kind === 'speech') interpreter.push(turn)
      else if (turn.kind === 'own') interpreter.aside(turn)
    },
    onPreview: ({ current, preview, speaker }) => {
      $('preview').textContent = [current, preview].filter(Boolean).join(' ')
      if (speaker != null) showSpeaking(speaker)
    },
  })

  const client = new SonioxClient({ config: { api_key: sonioxKey } })
  const recording = client.realtime.record({
    model: SONIOX_MODEL,
    audio_format: 'pcm_s16le',
    sample_rate: SAMPLE_RATE,
    num_channels: 1,
    language_hints: ['fr', 'en'],
    enable_speaker_diarization: true,
    enable_language_identification: true,
    // Soniox says its voice labels are most accurate without end-of-speech
    // detection. Without it the words are confirmed on a rolling basis instead
    // of at each pause, so turns are closed by the other rules in turns.js.
    enable_endpoint_detection: !voiceFirst,
    context: sonioxContext(glossary, glossaryEntries, { people, names }),
    source,
    auto_reconnect: true,
  })

  session = {
    id: Date.now().toString(36),
    model,
    speak: $('speak').checked,
    ctx, source, builder, interpreter, recording,
    turns: new Map(),
    delays: [],
    fresh: [],
    lastVoice: null,
    people,
    oneVoice: people === 1,
    voiceFirst,
    voices: new Set(),   // voice numbers Soniox has used
    hidden: new Set(),   // voice numbers the listener has hidden
    epoch: 0,            // goes up when the stream starts afresh and renumbers voices
    restartMs: 0,
    timeBase() { return source.startedAt === null ? null : source.startedAt + this.restartMs },
    timer: setInterval(() => {
      builder.tick()
      updateStats()
    }, 250),
    stopping: false,
  }
  const mine = session
  showHidden()

  recording.on('result', (result) => builder.addResult(result))
  recording.on('endpoint', () => builder.endpoint())
  recording.on('connected', () => {
    log(`soniox connected, model ${SONIOX_MODEL}`)
    setStatus('listening', 'live')
  })
  recording.on('state_change', ({ old_state: from, new_state: to, reason }) => log(`soniox ${from} -> ${to}${reason ? ` (${reason})` : ''}`))
  recording.on('reconnecting', ({ attempt }) => {
    log(`soniox reconnecting, attempt ${attempt}`, 'warn')
    setStatus('reconnecting', 'wait')
  })
  recording.on('reconnected', ({ resumed }) => {
    log(`soniox reconnected (${resumed ? 'same stream' : 'new stream, a gap is possible'})`, 'warn')
    setStatus('listening', 'live')
  })
  recording.on('session_restart', () => {
    // A new stream counts time from zero again, and numbers the voices afresh.
    if (source.startedAt !== null) mine.restartMs = (source.samplesSent / SAMPLE_RATE) * 1000
    mine.epoch++
    if (mine.hidden.size && session === mine) {
      mine.hidden.clear()
      showHidden()
      log('the stream started afresh and renumbered the voices: no voice is hidden now', 'warn')
      toast('The connection restarted and the voices were renumbered, so no voice is hidden now.')
    }
  })
  recording.on('error', (error) => {
    log(`soniox error: ${error && error.code ? `${error.code} ` : ''}${error && error.message ? error.message : error}`, 'error')
    if (session === mine && !mine.stopping) {
      banner(sonioxMessage(error))
      stop(true)
    }
  })
  recording.on('finished', () => log('soniox finished'))

  log(`start: source=${choice === 'mic' ? 'microphone' : choice} interpreter=${model} speak=${session.speak} `
    + `mic=\u00d7${micGain().toFixed(1)} noise-reduction=${$('noise').checked ? 'on' : 'off'} volume=${$('volume').value}% `
    + `people=${people || 'not given'} names=${names.length} voice-labels-first=${voiceFirst ? 'on' : 'off'} glossary=${glossaryEntries.length} `
    + `(${glossaryEntries.filter((entry) => entry.en || !entry.builtin).length} of the listener's own) `
    + `audio=${ctx.sampleRate}Hz page=${location.protocol}`)
  setStatus('connecting', 'wait')
  $('go').textContent = 'Stop'
  document.body.classList.add('running', 'started')
  window.scrollTo({ top: 0 })
  for (const id of LOCKED_WHILE_LISTENING) $(id).disabled = true
  try {
    if (navigator.wakeLock) mine.wake = await navigator.wakeLock.request('screen')
  } catch { /* the screen may dim; listening carries on while the page is open */ }
}

async function stop(failed = false) {
  const current = session
  if (!current || current.stopping) return
  current.stopping = true
  setStatus('finishing', 'wait')
  clearInterval(current.timer)
  try {
    if (failed) current.recording.cancel()
    else await Promise.race([current.recording.stop(), new Promise((resolve) => setTimeout(resolve, 6000))])
  } catch (error) {
    log(`stopping: ${error && error.message ? error.message : error}`, 'warn')
  }
  current.source.stop()
  current.builder.flush()
  try { if (current.wake) await current.wake.release() } catch { /* nothing to do */ }
  try { await current.ctx.close() } catch { /* nothing to do */ }

  // Let the interpreter finish what it already has.
  const deadline = Date.now() + 20000
  while ((current.interpreter.busy || current.interpreter.queue.length) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  // Anything still waiting will not be answered now.
  for (const entry of current.turns.values()) {
    if (entry.el && entry.el.classList.contains('pending')) {
      entry.el.classList.remove('pending')
      entry.el.classList.add('skipped')
      entry.enEl.textContent = '(stopped before this was interpreted)'
    }
  }
  current.finished = true
  updateStats()
  summarise(current)
  setLevel(0)
  showSpeaking(null)
  document.body.classList.remove('running', 'thinking')
  $('preview').textContent = ''
  $('go').textContent = 'Start'
  for (const id of LOCKED_WHILE_LISTENING) $(id).disabled = false
  setStatus(failed ? 'stopped after an error' : 'stopped', failed ? 'bad' : '')
  if (session === current) session = { ...current, finished: true }
}

function summarise(current) {
  const seconds = current.source.secondsSent
  const totals = current.interpreter.totals
  const sonioxUsd = (seconds / 3600) * prices.soniox_usd_per_audio_hour['stt-rt']
  const kinds = { speech: 0, filler: 0, own: 0 }
  const states = {}
  for (const entry of current.turns.values()) {
    kinds[entry.turn.kind]++
    if (entry.turn.kind === 'speech') states[entry.state] = (states[entry.state] || 0) + 1
  }
  const sorted = [...current.delays].sort((a, b) => a - b)
  const at = (q) => (sorted.length ? `${(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] / 1000).toFixed(1)}s` : '-')
  const seen = totals.input + totals.cacheRead + totals.cacheWrite
  log([
    'SUMMARY',
    `  interpreter ${current.model}, audio ${seconds.toFixed(0)} s`,
    `  turns: ${kinds.speech} interpreted or skipped, ${kinds.filler} fillers, ${kinds.own} in English; outcomes ${JSON.stringify(states)}`,
    current.oneVoice ? '  voices: one-to-one, labels not used'
      : `  voices told apart: ${current.voices.size} (${current.people ? `${current.people} people expected` : 'number of people not given'}), `
        + `hidden: ${current.hidden.size ? [...current.hidden].join(' ') : 'none'}, voice-labels-first ${current.voiceFirst ? 'on' : 'off'}`,
    `  delay from end of French to English appearing: typical ${at(0.5)}, slowest tenth ${at(0.9)} (${sorted.length} turns)`,
    `  ${MODELS[current.model].provider}: ${totals.calls} requests, input ${totals.input}, output ${totals.output}, cache read ${totals.cacheRead}, `
      + `cache write ${totals.cacheWrite}, context rebuilt ${totals.rebuilds} times, `
      + `reuse ${seen ? Math.round((100 * totals.cacheRead) / seen) : 0}%`,
    `  estimated cost: soniox $${sonioxUsd.toFixed(4)} + ${MODELS[current.model].provider} $${totals.usd.toFixed(4)} = $${(sonioxUsd + totals.usd).toFixed(4)}`
      + (seconds >= 60 ? `; per hour $${(((sonioxUsd + totals.usd) / seconds) * 3600).toFixed(2)}` : ''),
  ].join('\n'))
}

// --- page set-up ------------------------------------------------------------

async function copyText(text, button) {
  const label = button.textContent
  try {
    await navigator.clipboard.writeText(text)
    button.textContent = 'Copied'
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    document.body.append(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    button.textContent = ok ? 'Copied' : 'Could not copy'
  }
  setTimeout(() => { button.textContent = label }, 1500)
}

function init() {
  for (const [providerId, provider] of Object.entries(PROVIDERS)) {
    const group = document.createElement('optgroup')
    group.label = provider.group
    for (const [id, config] of Object.entries(MODELS)) {
      if (config.provider !== providerId) continue
      const option = document.createElement('option')
      option.value = id
      option.textContent = config.label
      group.append(option)
    }
    $('model').append(group)
  }
  if (store.get('defaults') !== '2') {
    store.set('model', DEFAULT_MODEL)   // the default changed from Opus; applied once, then the choice is kept
    store.set('defaults', '2')
  }
  $('model').value = MODELS[store.get('model')] ? store.get('model') : DEFAULT_MODEL
  for (const id of KEY_FIELDS) $(id).value = store.get(id)
  $('speak').checked = store.get('speak') === '1'
  $('people').value = store.get('people')
  $('names').value = store.get('names')
  $('names').addEventListener('input', () => store.set('names', $('names').value))
  $('voiceFirst').checked = store.get('voiceFirst') === '1'
  $('voiceFirst').addEventListener('change', () => store.set('voiceFirst', $('voiceFirst').checked ? '1' : ''))
  $('micGain').value = store.get('micGain', '0')
  $('volume').value = store.get('volume', '100')
  $('noise').checked = store.get('noise') === '1'
  showSound()
  $('micGain').addEventListener('input', () => {
    store.set('micGain', $('micGain').value)
    showSound()
    if (session && !session.finished) session.source.setGain(micGain())
  })
  $('volume').addEventListener('input', () => {
    store.set('volume', $('volume').value)
    showSound()
    if (session && !session.finished) session.source.setVolume(volume())
  })
  $('noise').addEventListener('change', () => store.set('noise', $('noise').checked ? '1' : ''))
  $('appName').value = store.get('appName')
  showName()
  $('appName').addEventListener('input', () => {
    store.set('appName', $('appName').value)
    showName()
  })
  listMics([], null)
  $('mic').addEventListener('change', () => store.set('mic', $('mic').value))
  findMics()
  renderGlossary()
  $('glossAdd').addEventListener('click', addGlossaryEntry)
  for (const id of ['glossFr', 'glossEn']) {
    $(id).addEventListener('keydown', (event) => { if (event.key === 'Enter') addGlossaryEntry() })
  }
  $('glossReset').addEventListener('click', () => saveGlossary(restore(glossaryEntries, glossary)))
  $('openSettings').addEventListener('click', () => openSettings())
  $('closeSettings').addEventListener('click', () => $('settings').close())
  // Keep the keys as soon as they are typed, so closing the page loses nothing.
  for (const id of KEY_FIELDS) {
    $(id).addEventListener('change', () => store.set(id, $(id).value.trim()))
  }
  $('detail').checked = store.get('detail') === '1'
  document.body.classList.toggle('detail', $('detail').checked)
  $('detail').addEventListener('change', () => {
    store.set('detail', $('detail').checked ? '1' : '')
    document.body.classList.toggle('detail', $('detail').checked)
  })
  // Tap a line to see the French behind it and the "wrong?" link.
  $('turns').addEventListener('click', (event) => {
    const en = event.target.closest('.en')
    if (en) en.parentElement.classList.toggle('open')
  })
  $('turns').addEventListener('keydown', (event) => {
    if ((event.key === 'Enter' || event.key === ' ') && event.target.classList.contains('en')) {
      event.preventDefault()
      event.target.parentElement.classList.toggle('open')
    }
  })
  window.addEventListener('scroll', () => { if (Date.now() >= autoUntil) setFollow(atLatest()) }, { passive: true })
  for (const type of ['touchstart', 'wheel']) window.addEventListener(type, () => { autoUntil = 0 }, { passive: true })
  $('latest').addEventListener('click', goToLatest)
  $('pricesDate').textContent = prices.as_of
  writeFlags(readFlags())

  $('source').addEventListener('change', () => { $('file').hidden = $('source').value !== 'file' })
  $('go').addEventListener('click', () => {
    if (session && !session.finished) stop()
    else start().catch((error) => {
      log(`start failed: ${error && error.message ? error.message : error}`, 'error')
      banner(sonioxMessage(error))
      if (session && !session.finished) stop(true)
    })
  })
  $('forget').addEventListener('click', () => {
    for (const id of KEY_FIELDS) {
      store.remove(id)
      $(id).value = ''
    }
  })
  $('copyFlags').addEventListener('click', (event) => copyText(JSON.stringify(readFlags(), null, 1), event.currentTarget))
  $('clearFlags').addEventListener('click', () => {
    writeFlags([])
    for (const el of document.querySelectorAll('.turn.flagged')) el.classList.remove('flagged')
  })
  $('copyLog').addEventListener('click', (event) => copyText(logLines.join('\n'), event.currentTarget))
  document.addEventListener('visibilitychange', () => {
    if (session && !session.finished) log(`page ${document.visibilityState}`, document.hidden ? 'warn' : 'info')
  })
  if (!window.isSecureContext) banner('This page must be opened over https for the microphone to work.')
  if (!$('sonioxKey').value || !$(PROVIDERS[MODELS[$('model').value].provider].keyId).value) openSettings()
  log(`ready. ${navigator.userAgent}`)
}

init()
