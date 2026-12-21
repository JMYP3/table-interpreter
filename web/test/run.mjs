// End-to-end check of docs/index.html in a real browser, with stand-ins for
// Soniox, Claude and OpenAI. The stand-in for Soniox replays a saved
// transcription of a test clip in step with the audio it receives; the
// stand-ins for Claude and OpenAI answer every request in the expected format.
//
// This shows the page's own logic works. It does not show that the real
// services accept what the page sends; that is checked on a real device.
//
// Needs testdata/clips/ESLO2_REPAS_1330_600-900.wav and its saved Soniox
// transcription in testdata/stt/ (see the README).

import assert from 'node:assert/strict'
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

// Playwright is installed with the machine, not with this project.
const { chromium } = createRequire(import.meta.url)('playwright')

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..', '..')
const CLIP = path.join(root, 'testdata', 'clips', 'ESLO2_REPAS_1330_600-900.wav')
const SAVED = path.join(root, 'testdata', 'stt', 'ESLO2_REPAS_1330_600-900.soniox.json')
const shots = process.env.SHOTS || ''

const html = await readFile(path.join(root, 'docs', 'index.html'))
const saved = JSON.parse(await readFile(SAVED, 'utf8')).tokens.filter((t) => t.start_ms != null && !t.is_audio_event)
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(html)
}).listen(0)
const url = `http://localhost:${server.address().port}/`
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const browser = await chromium.launch({
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${CLIP}`],
})

function mockSoniox(page, record, { reject = false } = {}) {
  return page.routeWebSocket(/soniox\.com/, (ws) => {
    record.url = ws.url()
    let config = null
    let bytes = 0
    let next = 0
    const emit = (all) => {
      const ms = bytes / 32
      const horizon = all ? Infinity : ms - 700
      const tokens = []
      while (next < saved.length && saved[next].end_ms <= Math.min(horizon, ms)) {
        const t = saved[next++]
        tokens.push({ text: t.text, start_ms: t.start_ms, end_ms: t.end_ms, confidence: t.confidence, is_final: true, speaker: t.speaker, language: t.language })
        const after = saved[next]
        if (config.enable_endpoint_detection !== false && (!after || after.start_ms - t.end_ms > 800)) tokens.push({ text: '<end>', is_final: true, confidence: 1 })
      }
      for (let i = next; i < saved.length && saved[i].end_ms <= ms; i++) {
        const t = saved[i]
        tokens.push({ text: t.text, start_ms: t.start_ms, end_ms: t.end_ms, confidence: t.confidence, is_final: false, speaker: t.speaker, language: t.language })
      }
      if (tokens.length) ws.send(JSON.stringify({ tokens, final_audio_proc_ms: Math.max(0, Math.round(Math.min(horizon, ms))), total_audio_proc_ms: Math.round(ms) }))
    }
    ws.onMessage((message) => {
      if (typeof message !== 'string') {
        bytes += message.length
        record.bytes = bytes
        emit(false)
        return
      }
      if (config === null) {
        config = JSON.parse(message)
        record.config = config
        if (reject) {
          ws.send(JSON.stringify({ tokens: [], error_code: 401, error_type: 'unauthenticated', error_message: 'Invalid API key.' }))
          ws.close()
        }
        return
      }
      if (message === '') {
        emit(true)
        ws.send(JSON.stringify({ tokens: [], final_audio_proc_ms: Math.round(bytes / 32), total_audio_proc_ms: Math.round(bytes / 32), finished: true }))
        record.finished = true
        ws.close()
        return
      }
      const parsed = JSON.parse(message)
      if (parsed.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: parsed.id }))
    })
  })
}

const CORS = {
  'access-control-allow-origin': '*', 'access-control-allow-headers': '*',
  'access-control-allow-methods': 'POST, OPTIONS', 'access-control-expose-headers': '*',
}

function mockClaude(page, calls, { fail = false, refuseFallbacks = false } = {}) {
  let cachedPrefix = ''
  return page.route('https://api.anthropic.com/**', async (route) => {
    const request = route.request()
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS })
    const body = JSON.parse(request.postData())
    calls.push({ url: request.url(), headers: request.headers(), body })
    if (fail) {
      return route.fulfill({
        status: 401, headers: { ...CORS, 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }),
      })
    }
    if (refuseFallbacks && body.fallbacks !== undefined) {
      return route.fulfill({
        status: 400, headers: { ...CORS, 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'fallbacks: not supported here' } }),
      })
    }
    const blocks = body.messages[0].content
    const marked = blocks.findIndex((b) => b.cache_control)
    const prefix = body.system.map((b) => b.text).join('') + blocks.slice(0, marked + 1).map((b) => b.text).join('')
    const total = body.system.map((b) => b.text).join('') + blocks.map((b) => b.text).join('')
    const tokens = (s) => Math.round(s.length / 3.5)
    let read = 0
    let write = 0
    if (marked >= 0 && tokens(prefix) >= 512) {
      if (cachedPrefix && prefix.startsWith(cachedPrefix)) {
        read = tokens(cachedPrefix)
        write = tokens(prefix) - read
      } else {
        write = tokens(prefix)
      }
      cachedPrefix = prefix
    }
    const input = tokens(total) - read - write

    const fresh = blocks[blocks.length - 1].text
    const lines = [...fresh.matchAll(/^(\d+)\|S\S+: (.*)$/gm)].map((m) => {
      const id = Number(m[1])
      return id % 6 === 0 ? `${id}|SKIP` : `${id}|EN ${m[2].split(' ').slice(0, 7).join(' ')}`
    })
    const text = lines.join('\n')
    const events = [
      ['message_start', { type: 'message_start', message: { id: `msg_${calls.length}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: input, output_tokens: 1, cache_read_input_tokens: read, cache_creation_input_tokens: write } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }],
    ]
    for (let i = 0; i < text.length; i += 9) {
      events.push(['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: text.slice(i, i + 9) } }])
    }
    events.push(
      ['content_block_stop', { type: 'content_block_stop', index: 1 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: tokens(text) + 20 } }],
      ['message_stop', { type: 'message_stop' }],
    )
    await sleep(450)
    return route.fulfill({
      status: 200, headers: { ...CORS, 'content-type': 'text/event-stream' },
      body: events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(''),
    })
  })
}

// OpenAI's chat endpoint, as its SDK describes it. Like the real Astra is
// reported to, the stand-in refuses to answer an Astra model without reasoning.
function mockOpenAI(page, calls) {
  let seen = ''
  return page.route('https://api.openai.com/**', async (route) => {
    const request = route.request()
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS })
    const body = JSON.parse(request.postData())
    calls.push({ url: request.url(), headers: request.headers(), body })
    if (/astra/.test(body.model) && ['none', 'minimal'].includes(body.reasoning_effort)) {
      return route.fulfill({
        status: 400, headers: { ...CORS, 'content-type': 'application/json' },
        body: JSON.stringify({ error: {
          message: `Unsupported value: 'reasoning_effort' does not support '${body.reasoning_effort}' with this model.`,
          type: 'invalid_request_error', param: 'reasoning_effort', code: 'unsupported_value',
        } }),
      })
    }
    const prompt = body.messages.map((m) => m.content).join('\n')
    const tokens = (text) => Math.round(text.length / 3.5)
    // What was read last time is reused when the new request starts the same way.
    let shared = 0
    while (shared < seen.length && shared < prompt.length && seen[shared] === prompt[shared]) shared++
    const read = tokens(prompt.slice(0, shared)) >= 1024 ? tokens(prompt.slice(0, shared)) : 0
    seen = prompt

    const fresh = body.messages[1].content.split('\nNEW TURNS\n')[1] || ''
    const lines = [...fresh.matchAll(/^(\d+)\|S\S+: (.*)$/gm)].map((m) => {
      const id = Number(m[1])
      return id % 6 === 0 ? `${id}|SKIP` : `${id}|EN ${m[2].split(' ').slice(0, 7).join(' ')}`
    })
    const text = lines.join('\n')
    const base = { id: `chatcmpl-${calls.length}`, object: 'chat.completion.chunk', created: 1766300000, model: `${body.model}-2026-11-20` }
    const chunks = [{ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }]
    for (let i = 0; i < text.length; i += 9) {
      chunks.push({ ...base, choices: [{ index: 0, delta: { content: text.slice(i, i + 9) }, finish_reason: null }] })
    }
    chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
    chunks.push({ ...base, choices: [], usage: {
      prompt_tokens: tokens(prompt), completion_tokens: tokens(text) + 64, total_tokens: tokens(prompt) + tokens(text) + 64,
      prompt_tokens_details: { cached_tokens: read }, completion_tokens_details: { reasoning_tokens: 64 },
    } })
    await sleep(450)
    return route.fulfill({
      status: 200, headers: { ...CORS, 'content-type': 'text/event-stream' },
      body: `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`,
    })
  })
}

async function open({ width = 390, height = 844, soniox = {}, claude = {}, keys = ['claude'] } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: shots ? 2 : 1, permissions: ['microphone'] })
  const page = await context.newPage()
  const problems = []
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`) })
  page.on('pageerror', (e) => problems.push(`page error: ${e.message}`))
  const record = {}
  const calls = []
  const openai = []
  await mockSoniox(page, record, soniox)
  await mockClaude(page, calls, claude)
  await mockOpenAI(page, openai)
  await page.goto(url)
  // With no keys saved, the page opens on Settings.
  await page.waitForSelector('#settings[open]')
  await page.fill('#sonioxKey', 'test-soniox-key')
  if (keys.includes('claude')) await page.fill('#claudeKey', 'sk-ant-test-key')
  if (keys.includes('openai')) await page.fill('#openaiKey', 'sk-openai-test-key')
  return { context, page, problems, record, calls, openai }
}

// Leave Settings and press Start.
async function begin(page) {
  await page.click('#closeSettings')
  await page.waitForSelector('#settings', { state: 'hidden' })
  await page.click('#go')
}

const interpreted = (page) => page.evaluate(() => [...document.querySelectorAll('.turn.speech .en')].filter((e) => e.textContent.startsWith('EN ')).length)
const logText = (page) => page.evaluate(() => document.getElementById('log').textContent)

// --- 1. microphone, default interpreter, 390 px wide ------------------------
{
  const { context, page, problems, record, calls } = await open()
  assert.equal(await page.inputValue('#model'), 'claude-sonnet-5-5', 'Sonnet is the default')
  await page.selectOption('#model', 'claude-opus-5-5')
  assert.ok(await page.locator('#mic option').count() >= 2, 'the microphones are listed once the page may use one')
  // Settings: say how many people there are, and add a name and a meaning to the glossary.
  await page.selectOption('#people', '4')
  await page.fill('#names', 'Muriel, Jean-Paul et Luc')
  assert.equal(await page.isChecked('#voiceFirst'), false, 'end-of-speech detection stays on unless asked')
  // The name at the top can be changed, and is kept on the device only.
  assert.equal(await page.textContent('#heroTitle'), 'Le Gist')
  assert.equal(await page.title(), 'Le Gist')
  await page.fill('#appName', 'À table chez les Dupont')
  assert.equal(await page.textContent('.brand .name'), 'À table chez les Dupont')
  assert.equal(await page.title(), 'À table chez les Dupont')
  assert.equal(await page.textContent('#heroTitle'), 'À table chez les Dupont', 'a name of their own becomes the headline')
  await page.fill('#appName', '')
  assert.equal(await page.textContent('.brand .name'), 'Le Gist', 'clearing it returns to Le Gist')
  await page.fill('#appName', 'À table chez les Dupont')
  // Sound: turn the microphone up to the maximum.
  assert.equal(await page.textContent('#micGainValue'), 'normal')
  await page.evaluate(() => {
    const slider = document.getElementById('micGain')
    slider.value = '18'
    slider.dispatchEvent(new Event('input', { bubbles: true }))
  })
  assert.equal(await page.textContent('#micGainValue'), '\u00d77.9 (max)')
  assert.equal(await page.textContent('#glossCount'), '60')
  await page.fill('#glossFr', 'Muriel')
  await page.click('#glossAdd')
  await page.fill('#glossFr', 'relou')
  await page.fill('#glossEn', 'annoying')
  await page.press('#glossEn', 'Enter')
  assert.equal(await page.textContent('#glossCount'), '61', 'a repeated word replaces the built-in entry')
  assert.equal(await page.locator('#glossList .chip.own').count(), 2)
  await page.locator('#glossList .chip button.x').nth(5).click()
  assert.equal(await page.textContent('#glossCount'), '60')
  await page.click('#glossReset')
  assert.equal(await page.textContent('#glossCount'), '61', 'the built-in entry comes back, the listener\'s own stay')
  if (shots) await page.screenshot({ path: path.join(shots, 'phone-settings.png'), fullPage: false })
  if (shots) {
    await page.locator('#glossList').scrollIntoViewIfNeeded()
    await page.screenshot({ path: path.join(shots, 'phone-glossary.png') })
  }
  await page.click('#closeSettings')
  if (shots) await page.screenshot({ path: path.join(shots, 'phone-ready.png') })
  await page.click('#openSettings')
  await begin(page)
  await page.waitForFunction(() => document.getElementById('status').textContent === 'listening', null, { timeout: 15000 })
  await page.waitForFunction(() => [...document.querySelectorAll('.turn.speech .en')].filter((e) => e.textContent.startsWith('EN ')).length >= 14, null, { timeout: 90000 })

  // What the page asked Soniox for.
  assert.match(record.url, /^wss:\/\/stt-rt\.soniox\.com\/transcribe-websocket/)
  const c = record.config
  assert.equal(c.model, 'stt-rt-v6')
  assert.equal(c.audio_format, 'pcm_s16le')
  assert.equal(c.sample_rate, 16000)
  assert.equal(c.num_channels, 1)
  assert.deepEqual(c.language_hints, ['fr', 'en'])
  assert.equal(c.enable_speaker_diarization, true)
  assert.equal(c.enable_language_identification, true)
  assert.equal(c.enable_endpoint_detection, true)
  assert.ok(c.context.terms.includes('relou'))
  assert.ok(c.context.terms.includes('Muriel'), 'glossary entries are sent to Soniox to listen out for')
  assert.equal(c.context.terms.filter((term) => term === 'Muriel').length, 1, 'a name already in the glossary is not repeated')
  assert.ok(c.context.terms.includes('Jean-Paul') && c.context.terms.includes('Luc'), 'the names at the table are listened out for')
  assert.deepEqual(c.context.general.find((entry) => entry.key === 'participants'),
    { key: 'participants', value: '4 French speakers, among them Muriel, Jean-Paul and Luc. One English speaker also takes part now and then.' })
  assert.equal(c.context.general.find((entry) => entry.key === 'setting').value, 'A family meal at home. Several people talk informally, often over each other.')
  assert.equal(c.api_key, undefined, 'the key must not travel in the opening message')

  // What the page asked Claude for.
  assert.ok(calls.length >= 4, `only ${calls.length} requests`)
  let previous = null
  for (const call of calls) {
    const { body, headers } = call
    assert.match(call.url, /\/v1\/messages/)
    assert.equal(headers.authorization, 'Bearer sk-ant-test-key', 'this SDK version sends the key as a bearer token')
    assert.equal(headers['anthropic-dangerous-direct-browser-access'], 'true')
    assert.match(headers['anthropic-beta'] || '', /server-side-fallback-2026-07-01/)
    assert.equal(body.model, 'claude-opus-5-5')
    assert.equal(body.fallbacks, 'default')
    assert.equal(body.betas, undefined)
    assert.equal(body.thinking, undefined)
    assert.deepEqual(body.output_config, { effort: 'low' })
    assert.equal(body.stream, true)
    assert.ok(body.system[0].text.startsWith('You are a simultaneous interpreter'))
    assert.match(body.system[0].text, /About 4 people are speaking French/)
    assert.match(body.system[0].text, /- The people at the table include Muriel, Jean-Paul and Luc\. These are names/)
    assert.match(body.system[0].text, /  - relou: annoying\n  - Muriel\n/, 'the listener\'s own entries reach the interpreter')
    assert.doesNotMatch(body.system[0].text, /bagnole/, 'built-in words without a meaning are not sent to the interpreter')
    assert.equal(body.messages.length, 1)
    const blocks = body.messages[0].content
    assert.equal(blocks[0].text, 'CONVERSATION SO FAR\n')
    assert.ok(blocks[blocks.length - 1].text.startsWith('\nNEW TURNS\n'))
    const marks = blocks.filter((b) => b.cache_control)
    assert.equal(marks.length, blocks.length > 2 ? 1 : 0)
    if (blocks.length > 2) assert.ok(blocks[blocks.length - 2].cache_control, 'the mark sits on the newest finished block')
    if (previous) {
      // The conversation so far only grows at the end, or was rebuilt as one block.
      const before = previous.slice(0, -1).map((b) => b.text)
      const now = blocks.slice(0, -1).map((b) => b.text)
      const grew = now.length === before.length + 1 && before.every((text, i) => text === now[i])
      assert.ok(grew || now.length === 2, 'history must be append-only')
      assert.match(now[now.length - 1], /\n\d+\|S\S+: .*\n=> /)
    }
    previous = blocks
  }

  // While listening: the set-up is folded away, the newest line sits clear of
  // the controls, and a dot has appeared for each voice heard.
  assert.equal(await page.evaluate(() => document.getElementById('settings').open), false)
  assert.ok(await page.evaluate(() => {
    const name = document.querySelector('.brand .name')
    return name.scrollWidth <= name.clientWidth
  }), 'a long name fits in the top bar on a phone')
  assert.equal(await page.locator('#seats i').count(), 4, 'a dot for each person expected')
  assert.ok(await page.locator('#seats i.heard').count() >= 2, 'filled in for each voice heard')
  await sleep(700)
  const clear = await page.evaluate(() => {
    const last = [...document.querySelectorAll('#turns .turn.shown')].pop().getBoundingClientRect()
    const dock = document.querySelector('.dock').getBoundingClientRect()
    return { lastBottom: Math.round(last.bottom), dockTop: Math.round(dock.top) }
  })
  assert.ok(clear.lastBottom <= clear.dockTop + 40, `the newest line is not hidden behind the controls: ${JSON.stringify(clear)}`)
  if (shots) await page.screenshot({ path: path.join(shots, 'phone-following.png') })
  // The microphone can be turned down again while listening, and the level follows.
  const levelAt = () => page.evaluate(async () => {
    let top = 0
    for (let i = 0; i < 20; i++) {
      top = Math.max(top, Number(document.documentElement.style.getPropertyValue('--level')))
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return top
  })
  const loud = await levelAt()
  await page.evaluate(() => {
    const slider = document.getElementById('micGain')
    slider.value = '-6'
    slider.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await sleep(400)
  const soft = await levelAt()
  assert.ok(loud > soft && loud >= 0.5, `turning the microphone down lowers the level: ${loud} then ${soft}`)

  // Reading view: only the English shows, skipped lines are out of the way,
  // and far more lines fit than voices' worth of cards would.
  assert.equal(await page.locator('#turns .turn.shown .fr').first().isVisible(), false)
  assert.equal(await page.locator('#turns .turn.skipped').first().isVisible(), false)

  // Scroll back to read: the page stays where it is and offers the way back.
  await page.mouse.move(195, 400)
  await page.mouse.wheel(0, -260)
  await sleep(300)
  const heldAt = await page.evaluate(() => window.scrollY)
  await page.waitForSelector('#latest:not([hidden])', { timeout: 30000 })
  assert.match(await page.textContent('#latest'), /^\u2193 \d+ new lines?$/)
  await sleep(1200)
  assert.equal(await page.evaluate(() => window.scrollY), heldAt, 'the page does not move while the reader is scrolled back')
  if (shots) await page.screenshot({ path: path.join(shots, 'phone-reading-back.png') })
  await page.click('#latest')
  await page.waitForSelector('#latest', { state: 'hidden', timeout: 5000 })
  await sleep(900)
  assert.ok(await page.evaluate(() => {
    const last = [...document.querySelectorAll('#turns .turn.shown')].pop().getBoundingClientRect()
    return last.bottom <= document.querySelector('.dock').getBoundingClientRect().top + 48
  }), 'the button returns to the newest line')

  // Flag a line and add a note.
  await page.locator('.turn.shown .en').first().click()
  assert.equal(await page.locator('.turn.open .fr').first().isVisible(), true, 'tapping a line shows the French behind it')
  await page.locator('.turn.open .flag').first().click()
  await page.locator('.turn.flagged .note').first().fill('should say something else')
  assert.equal(await page.textContent('#flagCount'), '1')
  const flags = await page.evaluate(() => JSON.parse(localStorage.getItem('ti.flags')))
  assert.equal(flags.length, 1)
  assert.equal(flags[0].note, 'should say something else')
  assert.ok(flags[0].french_heard.length > 0)

  const stats = await page.evaluate(() => ['statDelay', 'statCost', 'statEvening', 'statReuse'].map((id) => document.getElementById(id).textContent))
  assert.match(stats[0], /^\d+\.\d s$/)
  assert.match(stats[1], /^(\d+p|£\d+\.\d\d)$/)
  if (shots) await page.screenshot({ path: path.join(shots, 'phone-listening.png') })

  await page.click('#go')
  await page.waitForFunction(() => document.getElementById('status').textContent === 'stopped', null, { timeout: 40000 })
  assert.equal(record.finished, true, 'the stream was ended cleanly')
  assert.equal(await page.locator('.turn.pending').count(), 0, 'no line is left waiting after stopping')
  const log = await logText(page)
  assert.match(log, /SUMMARY/)
  assert.match(log, /start: .* mic=\u00d77\.9 noise-reduction=off volume=100% people=4 names=3 voice-labels-first=off /)
  assert.match(log, /voices told apart: \d+ \(4 people expected\), hidden: none, voice-labels-first off/)
  assert.doesNotMatch(log, /Muriel|Jean-Paul/, 'names are counted in the log, never written out')
  assert.match(await page.textContent('#statVoices'), /^Voices told apart so far: \d+ \(you said 4 people\)\.$/)
  assert.match(log, /microphone: "Fake[^"]*" noise-reduction=/)
  assert.match(await page.textContent('#micInUse'), /^In use: Fake/)
  assert.doesNotMatch(log, / error /)
  assert.doesNotMatch(log, /test-soniox-key|sk-ant-test-key/, 'keys must never be logged')
  assert.deepEqual(problems, [])
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390, 'no sideways scrolling on a phone')
  assert.equal(html.includes('\u2014'), false, 'the page itself uses no em dashes (the French transcription may)')
  console.log(`1. microphone: ${await interpreted(page)} turns interpreted in ${calls.length} requests; stats ${stats.join(' | ')}`)
  console.log(log.slice(log.indexOf('SUMMARY')).split('\n').slice(0, 6).join('\n'))
  if (shots) await page.screenshot({ path: path.join(shots, 'phone-stopped.png'), fullPage: true })
  await context.close()
}

// --- 2. an audio file, cheapest interpreter, desktop width ------------------
{
  const { context, page, problems, calls } = await open({ width: 1200, height: 800 })
  await page.selectOption('#model', 'claude-haiku-5-5')
  await page.selectOption('#source', 'file')
  await page.setInputFiles('#file', CLIP)
  await begin(page)
  await page.waitForFunction(() => [...document.querySelectorAll('.turn.speech .en')].filter((e) => e.textContent.startsWith('EN ')).length >= 5, null, { timeout: 60000 })
  const { body, headers } = calls[0]
  assert.equal(body.model, 'claude-haiku-5-5')
  assert.deepEqual(body.thinking, { type: 'disabled' })
  assert.equal(body.fallbacks, undefined)
  assert.doesNotMatch(headers['anthropic-beta'] || '', /fallback/)
  await page.click('#go')
  await page.waitForFunction(() => document.getElementById('status').textContent === 'stopped', null, { timeout: 40000 })
  assert.deepEqual(problems, [])
  if (shots) await page.screenshot({ path: path.join(shots, 'desktop-stopped.png') })
  console.log(`2. audio file with Haiku: ${await interpreted(page)} turns interpreted`)
  await context.close()
}

// --- 3. Claude rejects the key ---------------------------------------------
{
  const { context, page } = await open({ claude: { fail: true } })
  await begin(page)
  await page.waitForFunction(() => document.getElementById('banner').textContent.includes('Claude did not accept the API key'), null, { timeout: 60000 })
  assert.ok(await page.locator('.turn.failed').count() >= 1)
  await page.click('#go')
  await page.waitForFunction(() => document.getElementById('status').textContent === 'stopped', null, { timeout: 40000 })
  console.log('3. a rejected Claude key is reported in plain words')
  await context.close()
}

// --- 4. Soniox rejects the key ---------------------------------------------
{
  const { context, page } = await open({ soniox: { reject: true } })
  await begin(page)
  await page.waitForFunction(() => document.getElementById('status').textContent === 'stopped after an error', null, { timeout: 30000 })
  const banner = await page.textContent('#banner')
  console.log(`4. a rejected Soniox key: "${banner}"`)
  assert.match(banner, /Soniox did not accept the API key/)
  assert.equal(await page.textContent('#go'), 'Start')
  await context.close()
}

// --- 5. the API refuses an optional setting --------------------------------
{
  const { context, page, calls, record } = await open({ claude: { refuseFallbacks: true } })
  assert.equal(await page.inputValue('#model'), 'claude-sonnet-5-5')
  const second = await page.locator('#mic option').nth(2).getAttribute('value')
  await page.selectOption('#mic', second)
  await page.selectOption('#people', '1')   // a one-to-one conversation
  await begin(page)
  await page.waitForFunction(() => [...document.querySelectorAll('.turn.speech .en')].filter((e) => e.textContent.startsWith('EN ')).length >= 4, null, { timeout: 60000 })
  assert.equal(calls[0].body.fallbacks, 'default')
  assert.match(calls[0].body.system[0].text, /one-to-one conversation/)
  assert.equal(await page.locator('#seats i').count(), 1, 'one dot for the one French speaker')
  assert.match(record.config.context.general.find((entry) => entry.key === 'setting').value, /^Two people in conversation/)
  assert.equal(record.config.context.general.find((entry) => entry.key === 'participants').value, 'One French speaker and one English speaker.')
  assert.equal(await page.locator('.turn .hide').count(), 0, 'with one voice there is nothing to hide')
  assert.ok(await page.evaluate(() => [...document.querySelectorAll('#turns .turn.speech')].every((el) => el.dataset.voice === '1')),
    'every French line is the same voice, whatever labels the listening software gave')
  assert.deepEqual(calls[0].body.thinking, { type: 'between_tools' })
  assert.equal(calls[1].body.fallbacks, undefined)
  assert.equal(calls.filter((call) => call.body.fallbacks !== undefined).length, 1, 'the setting is dropped for the rest of the session')
  assert.match(await logText(page), /Trying again without the fallback setting/)
  assert.ok((await logText(page)).includes(`microphone: "${second}"`), 'the chosen microphone is the one used')
  assert.equal(await page.locator('.turn.failed').count(), 0)
  await page.click('#go')
  await page.waitForFunction(() => document.getElementById('status').textContent === 'stopped', null, { timeout: 40000 })
  console.log('5. a refused optional setting is dropped and the session carries on')
  await context.close()
}

// --- 6. favouring the voice labels, and hiding a voice ----------------------
{
  const { context, page, problems, record, calls } = await open()
  await page.selectOption('#model', 'claude-haiku-5-5')
  await page.selectOption('#people', '4')
  await page.check('#voiceFirst')
  await begin(page)
  await page.waitForFunction(() => [...document.querySelectorAll('.turn.speech .en')].filter((e) => e.textContent.startsWith('EN ')).length >= 8, null, { timeout: 90000 })
  assert.equal(record.config.enable_endpoint_detection, false, 'end-of-speech detection is turned off when asked')
  assert.doesNotMatch(await logText(page), /closed-by=endpoint/, 'turns are closed without an end-of-speech signal')
  assert.match(await logText(page), /voice-labels-first=on/)

  // Hide the voice that speaks most: tap one of its lines, then "hide voice".
  const voice = await page.evaluate(() => {
    const counts = {}
    for (const el of document.querySelectorAll('#turns .turn.shown')) counts[el.dataset.voice] = (counts[el.dataset.voice] || 0) + 1
    return Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0]
  })
  const row = page.locator(`#turns .turn.shown[data-voice="${voice}"]`).last()
  await row.locator('.en').click()
  assert.equal(await row.locator('.hide').textContent(), `hide voice ${voice}`)
  await row.locator('.hide').click()
  await sleep(300)   // anything sent before the tap has reached the stand-in by now
  const before = calls.length
  assert.equal(await page.locator(`#turns .turn[data-voice="${voice}"]:not(.away)`).count(), 0, 'every line of that voice is marked')
  assert.equal(await page.locator(`#turns .turn[data-voice="${voice}"]`).first().isVisible(), false, 'and is off the screen')
  assert.equal(await page.textContent('#toastText'), `Voice ${voice} is hidden from now on.`)
  assert.equal(await page.isVisible('#toastUndo'), true)
  assert.equal(await page.locator('#seats i.away').count(), 1, 'its dot is shown as hidden')
  if (shots) await page.screenshot({ path: path.join(shots, 'phone-hidden-voice.png') })
  // What it says next is kept off the screen and is not sent for interpreting.
  await page.waitForFunction((v) => [...document.querySelectorAll(`#turns .turn.away.skipped[data-voice="${v}"] .en`)]
    .some((e) => e.textContent === '(voice was hidden, not interpreted)'), voice, { timeout: 60000 })
  await sleep(1500)
  for (const call of calls.slice(before)) {
    const fresh = call.body.messages[0].content.at(-1).text
    assert.doesNotMatch(fresh, new RegExp(`^\\d+\\|S${voice}: `, 'm'), 'a hidden voice is not sent to the interpreter')
  }
  assert.match(await logText(page), new RegExp(`voice ${voice} hidden`))
  assert.match(await logText(page), new RegExp(`turn \\d+ voice=${voice} \\(hidden\\)`))
  // Settings lists it, and can bring it back.
  await page.click('#openSettings')
  assert.equal(await page.locator('#hiddenList button').count(), 1)
  assert.equal(await page.textContent('#hiddenList button'), `Show voice ${voice} again`)
  assert.match(await page.textContent('#statVoices'), /, 1 hidden\.$/)
  if (shots) {
    await page.locator('#hiddenBox').scrollIntoViewIfNeeded()
    await page.screenshot({ path: path.join(shots, 'phone-settings-voices.png') })
  }
  await page.click('#hiddenList button')
  assert.equal(await page.isVisible('#hiddenBox'), false)
  await page.click('#closeSettings')
  assert.equal(await page.locator('#turns .turn.away').count(), 0, 'its lines are back')
  assert.equal(await page.locator('#seats i.away').count(), 0)
  // Once it is back, what it says is interpreted again.
  const shownBefore = await page.locator(`#turns .turn.shown[data-voice="${voice}"]`).count()
  await page.waitForFunction(([v, n]) => document.querySelectorAll(`#turns .turn.shown[data-voice="${v}"]`).length > n, [voice, shownBefore], { timeout: 60000 })
  // Hide it again and use Undo.
  const again = page.locator(`#turns .turn.shown[data-voice="${voice}"]`).last()
  await again.locator('.en').click()
  await again.locator('.hide').click()
  assert.equal(await page.locator('#seats i.away').count(), 1)
  await page.click('#toastUndo')
  assert.equal(await page.locator('#turns .turn.away').count(), 0, 'Undo brings the voice back')
  assert.equal(await page.textContent('#toastText'), `Voice ${voice} is shown again.`)
  assert.equal(await page.isVisible('#toastUndo'), false)
  await page.click('#go')
  await page.waitForFunction(() => document.getElementById('status').textContent === 'stopped', null, { timeout: 40000 })
  assert.match(await logText(page), /voices told apart: \d+ \(4 people expected\), hidden: none, voice-labels-first on/)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390, 'no sideways scrolling on a phone')
  assert.deepEqual(problems, [])
  console.log(`6. voice labels first, and voice ${voice} hidden and brought back: ${await interpreted(page)} turns interpreted`)
  await context.close()
}

// --- 7. a GPT interpreter, with only the OpenAI key --------------------------
{
  const { context, page, problems, calls, openai } = await open({ keys: [] })
  assert.deepEqual(await page.locator('#model optgroup').evaluateAll((groups) => groups.map((g) => [g.label, g.children.length])),
    [['Claude (Anthropic)', 3], ['GPT (OpenAI)', 3]])
  await page.selectOption('#model', 'gpt-6.3-astra')
  // Without the key for the chosen interpreter, Start says which one is missing.
  await begin(page)
  await page.waitForSelector('#settings[open]')
  assert.equal(await page.textContent('#keysHint'), 'Enter the Soniox key and the OpenAI key, press Done, then Start.')
  await page.fill('#openaiKey', 'sk-openai-test-key')
  await begin(page)
  await page.waitForFunction(() => [...document.querySelectorAll('.turn.speech .en')].filter((e) => e.textContent.startsWith('EN ')).length >= 6, null, { timeout: 90000 })
  assert.equal(calls.length, 0, 'nothing is sent to Claude when a GPT interpreter is chosen')
  // OpenAI only reuses a prompt once it is long enough (1,024 tokens in the
  // stand-in, as OpenAI documents), so keep listening until that has happened.
  await page.waitForFunction(() => /openai \S+ turns=\d+ .* cache-read=[1-9]/.test(document.getElementById('log').textContent), null, { timeout: 150000 })
  // The least reasoning is asked for first; the level the model accepts is remembered.
  assert.deepEqual(openai.slice(0, 3).map((call) => call.body.reasoning_effort), ['none', 'minimal', 'low'])
  assert.ok(openai.length >= 5, `only ${openai.length} requests`)
  assert.ok(openai.slice(3).every((call) => call.body.reasoning_effort === 'low'), 'refused levels are not tried again')
  let earlier = null
  for (const { url: where, headers, body } of openai.slice(2)) {
    assert.match(where, /\/v1\/chat\/completions$/)
    assert.equal(headers.authorization, 'Bearer sk-openai-test-key')
    assert.equal(body.model, 'gpt-6.3-astra')
    assert.equal(body.stream, true)
    assert.deepEqual(body.stream_options, { include_usage: true })
    assert.equal(body.max_completion_tokens, 2000)
    assert.equal(body.prompt_cache_key, openai[0].body.prompt_cache_key, 'one cache key for the whole conversation')
    assert.deepEqual(body.messages.map((m) => m.role), ['developer', 'user'])
    assert.ok(body.messages[0].content.startsWith('You are a simultaneous interpreter'))
    assert.ok(body.messages[1].content.startsWith('CONVERSATION SO FAR\n'))
    const [history, fresh] = body.messages[1].content.split('\nNEW TURNS\n')
    assert.match(fresh, /^\d+\|S\S+: /)
    if (earlier !== null) assert.ok(history.startsWith(earlier), 'the conversation so far only grows at the end')
    earlier = history
  }
  await page.click('#go')
  await page.waitForFunction(() => document.getElementById('status').textContent === 'stopped', null, { timeout: 40000 })
  const log = await logText(page)
  assert.match(log, /OpenAI does not allow reasoning "none" on this model/)
  assert.match(log, /OpenAI does not allow reasoning "minimal" on this model .* Trying "low"\./)
  assert.match(log, /openai gpt-6\.3-astra-2026-11-20 turns=\d+ .* out=\d+ \(reasoning 64\) cache-read=\d+ /)
  assert.match(log, /\n {2}openai: \d+ requests, /)
  assert.match(log, /estimated cost: soniox \$[\d.]+ \+ openai \$[\d.]+ = /)
  assert.match(log, /cache-read=[1-9]\d* /, 'what OpenAI has already read is counted at the reuse price')
  assert.doesNotMatch(log, /This request was answered by/, 'a dated name for the same model is not a different model')
  assert.doesNotMatch(log, / error /)
  assert.doesNotMatch(log, /test-soniox-key|sk-openai-test-key/, 'keys must never be logged')
  assert.match(await page.textContent('#statCost'), /^(\d+p|£\d+\.\d\d)$/)
  assert.equal(await page.evaluate(() => localStorage.getItem('ti.openaiKey')), 'sk-openai-test-key')
  assert.equal(await page.evaluate(() => localStorage.getItem('ti.claudeKey')), null)
  // The browser notes the two refused reasoning levels in its console. Nothing else went wrong.
  assert.equal(problems.length, 2)
  assert.ok(problems.every((problem) => /status of 400/.test(problem)), problems.join(' | '))
  console.log(`7. GPT-6.3 Astra with only the OpenAI key: ${await interpreted(page)} turns interpreted in ${openai.length - 2} answered requests`)
  await context.close()
}

await browser.close()
server.close()
console.log('all browser checks passed')
