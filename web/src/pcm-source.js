// Audio sources for Soniox: the microphone, or an audio file played in real
// time. Both deliver 16 kHz mono 16-bit PCM in 100 ms chunks, which is what the
// recording is configured to send.

export const SAMPLE_RATE = 16000

// A limiter for boosted audio: it turns the level down the instant a sample
// would pass the ceiling and lets it recover slowly, so turning the microphone
// up lifts quiet voices without the loud ones being clipped. Self-contained,
// because its source is also placed inside the audio worklet below.
export function makeLimiter(rate, ceiling = 0.9, releaseMs = 120) {
  const release = Math.exp(-1 / ((rate * releaseMs) / 1000))
  let envelope = 0
  return (x) => {
    const size = x < 0 ? -x : x
    const faded = envelope * release
    envelope = size > faded ? size : faded
    return envelope > ceiling ? (x * ceiling) / envelope : x
  }
}

const WORKLET = `
const makeLimiter = ${makeLimiter.toString()}
class PcmTap extends AudioWorkletProcessor {
  constructor() {
    super()
    this.gain = 1
    this.limit = makeLimiter(${SAMPLE_RATE})
    this.port.onmessage = (event) => {
      if (typeof event.data.gain === 'number') this.gain = event.data.gain
    }
    this.ratio = sampleRate / ${SAMPLE_RATE}
    this.phase = 0
    this.sum = 0
    this.count = 0
    this.out = new Int16Array(${SAMPLE_RATE / 10})
    this.n = 0
    this.peak = 0
  }
  process(inputs) {
    const input = inputs[0]
    if (!input || input.length === 0) return true
    const a = input[0]
    const b = input.length > 1 ? input[1] : null
    for (let i = 0; i < a.length; i++) {
      this.sum += b ? (a[i] + b[i]) / 2 : a[i]
      this.count++
      this.phase++
      if (this.phase >= this.ratio) {
        this.phase -= this.ratio
        const s = Math.max(-1, Math.min(1, this.limit((this.sum / this.count) * this.gain)))
        this.sum = 0
        this.count = 0
        const abs = s < 0 ? -s : s
        if (abs > this.peak) this.peak = abs
        this.out[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff
        if (this.n === this.out.length) {
          const buf = this.out.buffer
          this.port.postMessage({ pcm: buf, peak: this.peak }, [buf])
          this.out = new Int16Array(${SAMPLE_RATE / 10})
          this.n = 0
          this.peak = 0
        }
      }
    }
    return true
  }
}
registerProcessor('pcm-tap', PcmTap)
`

// Implements the Soniox SDK's AudioSource interface (start, stop).
export class PcmSource {
  // kind: 'mic' or 'media'. For 'media', pass an <audio> element that is ready
  // to play. ctx is an AudioContext created inside the tap that started things,
  // which is what phones require.
  // gain: how much to turn the microphone up or down (1 is as it comes).
  // volume: how loud a recording is played (0 to 1). noiseReduction: ask the
  // device for its own voice processing instead of the plain microphone.
  // preferredMic: the name of the microphone to use, if the device offers it.
  constructor({ kind, ctx, media = null, monitor = true, gain = 1, volume = 1, noiseReduction = false,
    preferredMic = '', onLevel = null, onEnded = null, onInfo = null, onMic = null }) {
    this.preferredMic = preferredMic
    this.onMic = onMic || (() => {})
    this.kind = kind
    this.ctx = ctx
    this.media = media
    this.monitor = monitor
    this.gain = gain
    this.volume = volume
    this.noiseReduction = noiseReduction
    this.onLevel = onLevel
    this.onEnded = onEnded
    this.onInfo = onInfo || (() => {})
    this.samplesSent = 0
    this.startedAt = null   // when the first sample was captured, in Date.now() time
    this.stopped = false
  }

  async start(handlers) {
    if (!this.ctx.audioWorklet) throw new Error('This browser cannot capture audio this way (no AudioWorklet).')
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }))
    try {
      await this.ctx.audioWorklet.addModule(url)
    } finally {
      URL.revokeObjectURL(url)
    }
    if (this.ctx.state !== 'running') await this.ctx.resume()

    this.tap = new AudioWorkletNode(this.ctx, 'pcm-tap', { numberOfInputs: 1, numberOfOutputs: 0 })
    this.tap.port.onmessage = (event) => {
      if (this.stopped) return
      const { pcm, peak } = event.data
      if (this.startedAt === null) this.startedAt = Date.now() - 100
      this.samplesSent += pcm.byteLength / 2
      if (this.onLevel) this.onLevel(peak)
      handlers.onData(pcm)
    }

    if (this.kind === 'mic') {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('This browser does not give pages access to the microphone.')
      }
      // Plain microphone by default: phones' voice processing is made for one
      // person close to the phone and can thin out voices across a table.
      const processed = this.noiseReduction
      const ask = (deviceId) => navigator.mediaDevices.getUserMedia({
        audio: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          echoCancellation: processed, noiseSuppression: processed, autoGainControl: true, channelCount: 1,
        },
      })
      this.stream = await ask(null)
      let offered = []
      try {
        // Names are only given once the microphone has been allowed, so the
        // chosen one is looked up now and swapped in if it is not already in use.
        offered = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput' && d.label)
        const wanted = this.preferredMic && offered.find((d) => d.label === this.preferredMic)
        if (this.preferredMic && !wanted) {
          this.onInfo(`the chosen microphone is not connected; using the device's own choice`)
        } else if (wanted && this.stream.getAudioTracks()[0].label !== wanted.label) {
          for (const track of this.stream.getTracks()) track.stop()
          try {
            this.stream = await ask(wanted.deviceId)
          } catch (error) {
            this.onInfo(`could not switch to the chosen microphone (${error && error.name ? error.name : error}); using the device's own choice`)
            this.stream = await ask(null)
          }
        }
      } catch { /* some browsers do not list microphones */ }
      const track = this.stream.getAudioTracks()[0]
      try {
        const got = track.getSettings()
        this.onInfo(`microphone: "${track.label || 'unnamed'}" noise-reduction=${got.noiseSuppression} echo-cancelling=${got.echoCancellation} `
          + `automatic-level=${got.autoGainControl} rate=${got.sampleRate || '?'}Hz (asked for noise reduction ${processed ? 'on' : 'off'}); `
          + `offered: ${offered.map((d) => `"${d.label}"`).join(', ') || 'not listed'}`)
      } catch { /* some browsers do not say */ }
      this.onMic(track.label || '', offered.map((d) => d.label))
      this.tap.port.postMessage({ gain: this.gain })
      this.node = this.ctx.createMediaStreamSource(this.stream)
      this.node.connect(this.tap)
    } else {
      this.node = this.ctx.createMediaElementSource(this.media)
      this.node.connect(this.tap)
      if (this.monitor) {
        this.out = this.ctx.createGain()
        this.out.gain.value = this.volume
        this.node.connect(this.out)
        this.out.connect(this.ctx.destination)
      }
      this.media.addEventListener('ended', () => { if (this.onEnded) this.onEnded() }, { once: true })
      this.media.addEventListener('error', () => {
        handlers.onError(new Error('The audio could not be played.'))
      }, { once: true })
      await this.media.play()
    }
  }

  // Both can be changed while listening.
  setGain(gain) {
    this.gain = gain
    if (this.tap && this.kind === 'mic') this.tap.port.postMessage({ gain })
  }

  setVolume(volume) {
    this.volume = volume
    if (this.out) this.out.gain.value = volume
  }

  get secondsSent() {
    return this.samplesSent / SAMPLE_RATE
  }

  stop() {
    if (this.stopped) return
    this.stopped = true
    try { if (this.media) this.media.pause() } catch { /* nothing to do */ }
    try { if (this.node) this.node.disconnect() } catch { /* nothing to do */ }
    try { if (this.out) this.out.disconnect() } catch { /* nothing to do */ }
    try { if (this.tap) this.tap.disconnect() } catch { /* nothing to do */ }
    if (this.stream) for (const track of this.stream.getTracks()) track.stop()
  }
}
