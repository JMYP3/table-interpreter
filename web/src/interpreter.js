// Sends closed turns to Claude for interpreting and keeps the running cost.
//
// One request at a time. Turns that arrive while a request is running wait and
// go together in the next one, so a busy table is handled in batches instead
// of a growing queue.
//
// Every request is a single user message: the conversation so far (French and
// the English already given) followed by the new turns. Nothing the model
// produced is replayed as an assistant message, so there are no thinking
// blocks to carry. The conversation so far only ever grows at the end, which
// lets the API reuse it between requests at the cache-read price. When it gets
// long the oldest part is dropped, which costs one full re-read.

import Anthropic from '@anthropic-ai/sdk'

export const MODELS = {
  // Opus 5.5 always reasons before answering; low effort keeps that short.
  'claude-opus-5-5': { label: 'Opus 5.5 (best judgement, dearest)', thinking: null, fallbacks: true },
  // Sonnet 5.5 and Haiku 5.5 answer without reasoning first, for speed.
  'claude-sonnet-5-5': { label: 'Sonnet 5.5 (recommended)', thinking: { type: 'between_tools' }, fallbacks: true },
  'claude-haiku-5-5': { label: 'Haiku 5.5 (cheapest, more literal)', thinking: { type: 'disabled' }, fallbacks: false },
}

const HEADER = 'CONVERSATION SO FAR\n'
const HISTORY_MAX_CHARS = 9000
const HISTORY_KEEP_CHARS = 5000

export function describeError(error) {
  if (error instanceof Anthropic.AuthenticationError) return 'Claude did not accept the API key.'
  if (error instanceof Anthropic.PermissionDeniedError) return 'The Claude key is not allowed to use this model.'
  if (error instanceof Anthropic.RateLimitError) return 'Claude is rate limiting this key. It will keep trying.'
  if (error instanceof Anthropic.BadRequestError) return `Claude rejected the request: ${error.message}`
  if (error instanceof Anthropic.APIConnectionError) return 'Could not reach Claude. Check the connection.'
  if (error instanceof Anthropic.APIError) return `Claude returned an error (${error.status}): ${error.message}`
  return `Interpreting failed: ${error && error.message ? error.message : error}`
}

// Reads the reply so far. Lines look like "17|English" or "17|SKIP".
export function parseReply(text, finished) {
  const out = new Map()
  const lines = text.split('\n')
  let last = null
  lines.forEach((line, index) => {
    const match = line.match(/^\s*(\d+)\s*\|\s?(.*)$/)
    if (match) {
      last = Number(match[1])
      out.set(last, { text: match[2].trim(), complete: finished || index < lines.length - 1 })
    } else if (last !== null && line.trim()) {
      const entry = out.get(last)
      entry.text = `${entry.text} ${line.trim()}`.trim()
      entry.complete = finished || index < lines.length - 1
    }
  })
  return out
}

export class Interpreter {
  constructor({ apiKey, model, system, prices, onTurn, onUsage, onLog }) {
    this.client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true })
    this.model = model
    this.config = { ...MODELS[model] }
    this.system = system
    this.prices = prices
    this.onTurn = onTurn
    this.onUsage = onUsage
    this.onLog = onLog
    this.queue = []
    this.asides = []      // English spoken at the table since the last request
    this.history = []     // text blocks, oldest first
    this.busy = false
    this.stopped = false
    this.totals = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, rebuilds: 0 }
  }

  // A French turn to interpret.
  push(turn) {
    this.queue.push(turn)
    this.pump()
  }

  // English heard at the table, kept as context for what follows.
  aside(turn) {
    this.asides.push(turn)
  }

  // Takes back turns that are still waiting to be sent, and returns them.
  drop(test) {
    const dropped = this.queue.filter(test)
    this.queue = this.queue.filter((turn) => !test(turn))
    return dropped
  }

  stop() {
    this.stopped = true
    this.queue = []
    if (this.stream) this.stream.abort()
  }

  async pump() {
    if (this.busy || this.stopped || this.queue.length === 0) return
    this.busy = true
    const batch = this.queue.splice(0)
    const asides = this.asides.splice(0)
    try {
      await this.run(batch, asides)
    } catch (error) {
      if (!(error instanceof Anthropic.APIUserAbortError)) {
        this.onLog(describeError(error), 'error')
        for (const turn of batch) this.onTurn(turn.id, { state: 'failed' })
      }
    } finally {
      this.busy = false
      this.pump()
    }
  }

  async run(batch, asides) {
    const lines = []
    for (const turn of asides) lines.push(`(Said in English by ${turn.speaker === 'you' ? 'the listener' : `S${turn.speaker}`}: ${turn.text})`)
    for (const turn of batch) lines.push(`${turn.id}|S${turn.speaker}: ${turn.marked}`)

    const content = [{ type: 'text', text: HEADER }]
    this.history.forEach((text, index) => {
      const block = { type: 'text', text }
      if (index === this.history.length - 1) block.cache_control = { type: 'ephemeral' }
      content.push(block)
    })
    content.push({ type: 'text', text: `\nNEW TURNS\n${lines.join('\n')}` })

    const build = () => {
      const params = {
        model: this.model,
        max_tokens: 2000,
        system: [{ type: 'text', text: this.system }],
        messages: [{ role: 'user', content }],
        output_config: { effort: 'low' },
      }
      if (this.config.thinking) params.thinking = this.config.thinking
      if (this.config.fallbacks) {
        // If the model declines a request, the API retries it on another model.
        params.betas = ['server-side-fallback-2026-07-01']
        params.fallbacks = 'default'
      }
      return params
    }

    const sentAt = Date.now()
    let firstTextAt = null
    let text = ''
    const said = new Map()   // turn id -> last text reported
    const report = (finished) => {
      const reply = parseReply(text, finished)
      for (const turn of batch) {
        const entry = reply.get(turn.id)
        if (!entry) continue
        const skip = entry.text.toUpperCase() === 'SKIP'
        if (!entry.complete && 'SKIP'.startsWith(entry.text.toUpperCase())) continue
        const key = `${entry.text}|${entry.complete}`
        if (said.get(turn.id) === key) continue
        said.set(turn.id, key)
        this.onTurn(turn.id, {
          state: entry.complete ? (skip ? 'skipped' : 'done') : 'streaming',
          english: skip ? '' : entry.text,
          firstTextAt,
          doneAt: entry.complete ? Date.now() : null,
        })
      }
      return reply
    }

    for (const turn of batch) this.onTurn(turn.id, { state: 'sent', sentAt })
    let message
    for (;;) {
      try {
        this.stream = this.client.beta.messages.stream(build())
        this.stream.on('text', (delta) => {
          if (firstTextAt === null) firstTextAt = Date.now()
          text += delta
          report(false)
        })
        message = await this.stream.finalMessage()
        break
      } catch (error) {
        // If the API rejects the request outright, drop the optional settings
        // one at a time and try again, so one unsupported option does not stop
        // the whole session. Each step is logged with the API's own message.
        if (!(error instanceof Anthropic.BadRequestError)) throw error
        if (this.config.fallbacks) {
          this.config.fallbacks = false
          this.onLog(`Claude rejected the request (${error.message}). Trying again without the fallback setting.`, 'warn')
        } else if (this.config.thinking) {
          this.config.thinking = null
          this.onLog(`Claude rejected the request (${error.message}). Trying again without the thinking setting.`, 'warn')
        } else {
          throw error
        }
      }
    }
    this.stream = null
    const doneAt = Date.now()

    if (message.stop_reason === 'refusal') {
      this.onLog('Claude declined to interpret a turn.', 'warn')
    } else if (message.stop_reason === 'max_tokens') {
      this.onLog('A reply was cut short by the length limit.', 'warn')
    }
    const reply = report(true)
    const answers = []
    for (const turn of batch) {
      const entry = reply.get(turn.id)
      if (!entry) this.onTurn(turn.id, { state: message.stop_reason === 'refusal' ? 'failed' : 'skipped', english: '', doneAt })
      answers.push(`${turn.id}|S${turn.speaker}: ${turn.marked}\n=> ${entry ? entry.text : 'SKIP'}`)
    }
    for (const turn of asides) answers.unshift(`(Said in English by ${turn.speaker === 'you' ? 'the listener' : `S${turn.speaker}`}: ${turn.text})`)
    this.remember(`\n${answers.join('\n')}`)
    this.account(message, { sentAt, firstTextAt, doneAt, turns: batch.length })
  }

  remember(block) {
    this.history.push(block)
    let size = this.history.reduce((sum, text) => sum + text.length, 0)
    if (size <= HISTORY_MAX_CHARS) return
    while (this.history.length > 1 && size > HISTORY_KEEP_CHARS) size -= this.history.shift().length
    this.history = [this.history.join('')]
    this.totals.rebuilds++
  }

  account(message, timing) {
    const usage = message.usage || {}
    const price = this.prices[message.model] || this.prices[this.model]
    const t = this.totals
    const input = usage.input_tokens || 0
    const output = usage.output_tokens || 0
    const read = usage.cache_read_input_tokens || 0
    const write = usage.cache_creation_input_tokens || 0
    const usd = (input * price.input + output * price.output + read * price.cache_read + write * price.cache_write) / 1e6
    t.calls++
    t.input += input
    t.output += output
    t.cacheRead += read
    t.cacheWrite += write
    t.usd += usd
    if (message.model && message.model !== this.model) this.onLog(`This request was answered by ${message.model}.`, 'warn')
    this.onUsage({ ...t }, {
      ...timing, input, output, read, write, usd, model: message.model, stop: message.stop_reason,
    })
  }
}
