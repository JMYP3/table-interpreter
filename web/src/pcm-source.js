// Audio sources for Soniox: the microphone, or an audio file played in real
// time. Both deliver 16 kHz mono 16-bit PCM in 100 ms chunks, which is what the
// recording is configured to send.

export const SAMPLE_RATE = 16000

const WORKLET = `
class PcmTap extends AudioWorkletProcessor {
  constructor() {
    super()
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
        const s = Math.max(-1, Math.min(1, this.sum / this.count))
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
  constructor({ kind, ctx, media = null, monitor = true, onLevel = null, onEnded = null }) {
    this.kind = kind
    this.ctx = ctx
    this.media = media
    this.monitor = monitor
    this.onLevel = onLevel
    this.onEnded = onEnded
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
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 },
      })
      this.node = this.ctx.createMediaStreamSource(this.stream)
      this.node.connect(this.tap)
    } else {
      this.node = this.ctx.createMediaElementSource(this.media)
      this.node.connect(this.tap)
      if (this.monitor) this.node.connect(this.ctx.destination)
      this.media.addEventListener('ended', () => { if (this.onEnded) this.onEnded() }, { once: true })
      this.media.addEventListener('error', () => {
        handlers.onError(new Error('The audio could not be played.'))
      }, { once: true })
      await this.media.play()
    }
  }

  get secondsSent() {
    return this.samplesSent / SAMPLE_RATE
  }

  stop() {
    if (this.stopped) return
    this.stopped = true
    try { if (this.media) this.media.pause() } catch { /* nothing to do */ }
    try { if (this.node) this.node.disconnect() } catch { /* nothing to do */ }
    try { if (this.tap) this.tap.disconnect() } catch { /* nothing to do */ }
    if (this.stream) for (const track of this.stream.getTracks()) track.stop()
  }
}
