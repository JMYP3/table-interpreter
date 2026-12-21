// Sends closed turns to the chosen model for interpreting and keeps the running
// cost. Claude models are called with Anthropic's SDK, GPT models with OpenAI's.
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
import OpenAI from 'openai'

export const PROVIDERS = {
  claude: { name: 'Claude', group: 'Claude (Anthropic)', keyId: 'claudeKey' },
  openai: { name: 'OpenAI', group: 'GPT (OpenAI)', keyId: 'openaiKey' },
}

// GPT models are asked for the least reasoning they allow, for speed. A model
// that refuses a level is asked for the next one, and last for its own default.
const LEAST_REASONING = ['none', 'minimal', 'low', null]

export const MODELS = {
  // Opus 5.5 always reasons before answering; low effort keeps that short.
  'claude-opus-5-5': { provider: 'claude', label: 'Opus 5.5 (best judgement, dearest)', thinking: null, fallbacks: true },
  // Sonnet 5.5 and Haiku 5.5 answer without reasoning first, for speed.
  'claude-sonnet-5-5': { provider: 'claude', label: 'Sonnet 5.5 (recommended)', thinking: { type: 'between_tools' }, fallbacks: true },
  'claude-haiku-5-5': { provider: 'claude', label: 'Haiku 5.5 (cheapest, more literal)', thinking: { type: 'disabled' }, fallbacks: false },
  'gpt-6.3-astra': { provider: 'openai', label: 'GPT-6.3 Astra (largest, dearest, reasons first)', efforts: LEAST_REASONING },
  'gpt-6.2-sol': { provider: 'openai', label: 'GPT-6.2 Sol (about the price of Sonnet)', efforts: LEAST_REASONING },
  'gpt-6-luna': { provider: 'openai', label: 'GPT-6 Luna (cheapest)', efforts: LEAST_REASONING },
}

const HEADER = 'CONVERSATION SO FAR\n'
const HISTORY_MAX_CHARS = 9000
const HISTORY_KEEP_CHARS = 5000

export function describeError(error, provider = 'claude') {
  const openai = provider === 'openai'
  const SDK = openai ? OpenAI : Anthropic
  const name = PROVIDERS[provider].name
  if (error instanceof SDK.AuthenticationError) return `${name} did not accept the API key.`
  if (error instanceof SDK.PermissionDeniedError) return `The ${name} key is not allowed to use this model.`
  if (error instanceof SDK.NotFoundError) return `${name} does not offer this model to this key.`
  if (error instanceof SDK.RateLimitError) {
    return openai ? 'OpenAI is rate limiting this key, or the account has no credit left.' : 'Claude is rate limiting this key. It will keep trying.'
  }
  if (error instanceof SDK.BadRequestError) return `${name} rejected the request: ${error.message}`
  if (error instanceof SDK.APIConnectionError) {
    // From a browser, OpenAI's refusal of a wrong key can be unreadable and look like no connection.
    return openai ? 'Could not reach OpenAI. Check the connection, and check the key: from a browser a wrong key can look like this.'
      : 'Could not reach Claude. Check the connection.'
  }
  if (error instanceof SDK.APIError) return `${name} returned an error (${error.status}): ${error.message}`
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
    this.model = model
    this.config = { ...MODELS[model] }
    this.provider = this.config.provider
    if (this.provider === 'openai') {
      this.client = new OpenAI({ apiKey, dangerouslyAllowBrowser: true })
      this.config.efforts = [...this.config.efforts]
      // Lets OpenAI keep this conversation's requests together, so the part already read is reused.
      this.cacheKey = `conversation-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    } else {
      this.client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true })
    }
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
    if (this.stream) {
      if (typeof this.stream.abort === 'function') this.stream.abort()
      else this.stream.controller.abort()
    }
  }

  async pump() {
    if (this.busy || this.stopped || this.queue.length === 0) return
    this.busy = true
    const batch = this.queue.splice(0)
    const asides = this.asides.splice(0)
    try {
      await this.run(batch, asides)
    } catch (error) {
      if (!(error instanceof Anthropic.APIUserAbortError) && !(error instanceof OpenAI.APIUserAbortError)) {
        this.onLog(describeError(error, this.provider), 'error')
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
    const fresh = `\nNEW TURNS\n${lines.join('\n')}`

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
    const onText = (delta) => {
      if (firstTextAt === null) firstTextAt = Date.now()
      text += delta
      report(false)
    }

    for (const turn of batch) this.onTurn(turn.id, { state: 'sent', sentAt })
    const answer = this.provider === 'openai' ? await this.askOpenAI(fresh, onText) : await this.askClaude(fresh, onText)
    this.stream = null
    const doneAt = Date.now()

    if (answer.stop === 'refusal') {
      this.onLog(`${PROVIDERS[this.provider].name} declined to interpret a turn.`, 'warn')
    } else if (answer.stop === 'length') {
      this.onLog('A reply was cut short by the length limit.', 'warn')
    }
    const reply = report(true)
    const answers = []
    for (const turn of batch) {
      const entry = reply.get(turn.id)
      if (!entry) this.onTurn(turn.id, { state: answer.stop === 'refusal' ? 'failed' : 'skipped', english: '', doneAt })
      answers.push(`${turn.id}|S${turn.speaker}: ${turn.marked}\n=> ${entry ? entry.text : 'SKIP'}`)
    }
    for (const turn of asides) answers.unshift(`(Said in English by ${turn.speaker === 'you' ? 'the listener' : `S${turn.speaker}`}: ${turn.text})`)
    this.remember(`\n${answers.join('\n')}`)
    this.account(answer, { sentAt, firstTextAt, doneAt, turns: batch.length })
  }

  // One request to Claude. Returns how it ended and what it used.
  async askClaude(fresh, onText) {
    const content = [{ type: 'text', text: HEADER }]
    this.history.forEach((text, index) => {
      const block = { type: 'text', text }
      if (index === this.history.length - 1) block.cache_control = { type: 'ephemeral' }
      content.push(block)
    })
    content.push({ type: 'text', text: fresh })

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

    let message
    for (;;) {
      try {
        this.stream = this.client.beta.messages.stream(build())
        this.stream.on('text', onText)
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
    const usage = message.usage || {}
    return {
      stop: message.stop_reason === 'refusal' ? 'refusal' : message.stop_reason === 'max_tokens' ? 'length' : 'end',
      model: message.model,
      input: usage.input_tokens || 0,
      output: usage.output_tokens || 0,
      read: usage.cache_read_input_tokens || 0,
      write: usage.cache_creation_input_tokens || 0,
      reasoning: null,
    }
  }

  // One request to OpenAI. The instructions go first and the conversation so
  // far only grows at the end, so OpenAI reuses what it has already read.
  async askOpenAI(fresh, onText) {
    const messages = [
      { role: 'developer', content: this.system },
      { role: 'user', content: `${HEADER}${this.history.join('')}${fresh}` },
    ]
    for (;;) {
      const effort = this.config.efforts[0]
      const params = {
        model: this.model,
        messages,
        max_completion_tokens: 2000,
        stream: true,
        stream_options: { include_usage: true },
        prompt_cache_key: this.cacheKey,
      }
      if (effort) params.reasoning_effort = effort
      try {
        this.stream = await this.client.chat.completions.create(params)
        let finish = null
        let refused = false
        let usage = {}
        let model = this.model
        for await (const chunk of this.stream) {
          if (chunk.model) model = chunk.model
          if (chunk.usage) usage = chunk.usage
          const choice = chunk.choices && chunk.choices[0]
          if (!choice) continue
          if (choice.delta && choice.delta.content) onText(choice.delta.content)
          if (choice.delta && choice.delta.refusal) refused = true
          if (choice.finish_reason) finish = choice.finish_reason
        }
        const details = usage.prompt_tokens_details || {}
        const read = details.cached_tokens || 0
        const write = details.cache_write_tokens || 0
        return {
          stop: refused || finish === 'content_filter' ? 'refusal' : finish === 'length' ? 'length' : 'end',
          model,
          input: Math.max(0, (usage.prompt_tokens || 0) - read - write),
          output: usage.completion_tokens || 0,
          read,
          write,
          reasoning: (usage.completion_tokens_details || {}).reasoning_tokens ?? null,
        }
      } catch (error) {
        // A model that does not allow this little reasoning says so before it
        // answers anything. Ask for the next level, and remember it.
        const aboutReasoning = error instanceof OpenAI.BadRequestError
          && (error.param === 'reasoning_effort' || /reasoning/i.test(error.message || ''))
        if (!aboutReasoning || this.config.efforts.length < 2) throw error
        const refusedLevel = this.config.efforts.shift()
        const next = this.config.efforts[0]
        this.onLog(`OpenAI does not allow reasoning "${refusedLevel}" on this model (${error.message}). `
          + `Trying ${next ? `"${next}"` : 'the model\'s own default'}.`, 'warn')
      }
    }
  }

  remember(block) {
    this.history.push(block)
    let size = this.history.reduce((sum, text) => sum + text.length, 0)
    if (size <= HISTORY_MAX_CHARS) return
    while (this.history.length > 1 && size > HISTORY_KEEP_CHARS) size -= this.history.shift().length
    this.history = [this.history.join('')]
    this.totals.rebuilds++
  }

  account(answer, timing) {
    const price = this.prices[answer.model] || this.prices[this.model]
    const t = this.totals
    const { input, output, read, write } = answer
    const usd = (input * price.input + output * price.output + read * price.cache_read + write * price.cache_write) / 1e6
    t.calls++
    t.input += input
    t.output += output
    t.cacheRead += read
    t.cacheWrite += write
    t.usd += usd
    // OpenAI answers with a dated name for the same model; only a different model is worth a warning.
    if (answer.model && answer.model !== this.model && !answer.model.startsWith(`${this.model}-`)) {
      this.onLog(`This request was answered by ${answer.model}.`, 'warn')
    }
    this.onUsage({ ...t }, {
      ...timing, input, output, read, write, usd, model: answer.model, stop: answer.stop,
      reasoning: answer.reasoning, provider: this.provider,
    })
  }
}
