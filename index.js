/**
 * voice-realtime — Host half.
 *
 * One live streaming stream per browser-side "listen" id. The browser posts
 * raw PCM (16 kHz, mono, Int16LE) chunks; this module feeds them into
 * sherpa-onnx streaming zipformer (partial text) + silero VAD (2 s silence
 * ends a sentence), then re-checks the finished sentence with the profile's
 * speechToText service (sensevoice-local) before handing the final text back.
 *
 * Routes (all same-origin under /voice-realtime/api):
 *   POST /open   { id }           -> create a live stream
 *   POST /audio?id=...  raw PCM   -> feed a chunk, returns { partial, finals }
 *   POST /close  { id }           -> destroy a stream
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'

export const name = 'voice-realtime'
export const inject = ['webServer']

const API = '/voice-realtime/api'
const OPEN = `${API}/open`
const AUDIO = `${API}/audio`
const CLOSE = `${API}/close`
const MAX_BODY = 1024 * 1024

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')

const DEFAULTS = {
  modelDir: join(DSH_HOME, 'voice-realtime', 'streaming-zipformer-bilingual-zh-en-2023-02-20'),
  vadModel: join(DSH_HOME, 'speech-to-text', 'sensevoice', 'models', 'silero', 'silero_vad.onnx'),
  providerId: 'sensevoice-local',
  language: 'auto',
  reviewTimeoutMs: 25000,
  logFile: join(DSH_HOME, 'voice-realtime', 'host.log'),
  threshold: 0.5,
  minSilenceSeconds: 2.0,
  minSpeechSeconds: 0.25,
  maxSpeechSeconds: 30,
  numThreads: 2,
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Collapse the spaces the streaming model puts between CJK tokens. */
function cleanCjk(text) {
  return String(text || '')
    .replace(/([\u3400-\u9fff\u3000-\u303f\uff00-\uffef])\s+(?=[\u3400-\u9fff\u3000-\u303f\uff00-\uffef])/g, '$1')
    .trim()
}

function wavFromFloats(f32, sampleRate = 16000) {
  const n = f32.length
  const buf = Buffer.alloc(44 + n * 2)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + n * 2, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) {
    let s = Math.max(-1, Math.min(1, f32[i]))
    buf.writeInt16LE(Math.round(s < 0 ? s * 32768 : s * 32767), 44 + i * 2)
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  try { mkdirSync(dirname(cfg.logFile), { recursive: true }) } catch {}
  const log = (msg) => { try { appendFileSync(cfg.logFile, `${new Date().toISOString()} ${msg}\n`) } catch {} }

  /** @type {Map<string, any>} */
  const sessions = new Map()
  let recognizer = null
  let sherpaMod = null
  let finalSeq = 0
  let openSeq = 0

  function getSherpa() {
    if (sherpaMod) return sherpaMod
    const bases = [
      process.env.DSH_INSTALL_DIR,
      process.resourcesPath ? join(process.resourcesPath, 'app.asar', 'dsh') : null,
      join(dirname(process.execPath), 'resources', 'app.asar', 'dsh'),
      join(dirname(process.execPath), '..', 'resources', 'app.asar', 'dsh'),
    ].filter(Boolean)
    let lastErr = null
    for (const base of bases) {
      try {
        const req = createRequire(join(base, 'package.json'))
        sherpaMod = req('sherpa-onnx-node')
        log(`sherpa-onnx-node loaded from ${base}`)
        return sherpaMod
      } catch (err) {
        lastErr = err
      }
    }
    throw new Error(`找不到 sherpa-onnx-node：${String(lastErr && lastErr.message || lastErr)}`)
  }

  function getRecognizer() {
    if (recognizer) return recognizer
    const sherpa = getSherpa()
    const m = cfg.modelDir
    recognizer = new sherpa.OnlineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        transducer: {
          encoder: join(m, 'encoder-epoch-99-avg-1.int8.onnx'),
          decoder: join(m, 'decoder-epoch-99-avg-1.int8.onnx'),
          joiner: join(m, 'joiner-epoch-99-avg-1.int8.onnx'),
        },
        tokens: join(m, 'tokens.txt'),
        numThreads: cfg.numThreads,
        provider: 'cpu',
        debug: 0,
      },
      decodingMethod: 'greedy_search',
      maxActivePaths: 4,
      enableEndpoint: 0,
    })
    log(`recognizer ready (model=${m})`)
    return recognizer
  }

  const sendJson = (res, code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(body))
  }

  const readRaw = (req, limit) =>
    new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > limit) {
          reject(new Error('请求太大'))
          try { req.destroy() } catch {}
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks)))
      req.on('error', reject)
    })

  const readJson = async (req) => {
    const buf = await readRaw(req, 64 * 1024)
    try { return JSON.parse(buf.toString('utf8') || '{}') } catch { return {} }
  }

  function destroy(st, why) {
    if (!st || st.closed) return
    st.closed = true
    sessions.delete(st.id)
    try { st.vad.reset() } catch {}
    try { recognizer && recognizer.reset(st.stream) } catch {}
    log(`[${st.id}] close (${why || ''})`)
  }

  /** VAD said a sentence ended: snapshot streaming text + audio, reset stream, review async. */
  function finalize(st) {
    let text = ''
    try { text = cleanCjk(recognizer.getResult(st.stream).text || '') } catch {}
    try { recognizer.reset(st.stream) } catch {}
    st.partial = ''
    const audio = st.audio
    st.audio = []
    st.buffered = 0
    if (st.closed) return
    if (!text) {
      log(`[${st.id}] segment ended with empty streaming text; skipped`)
      return
    }
    st.reviewChain = st.reviewChain
      .then(() => review(st, audio, text))
      .catch((err) => log(`[${st.id}] review chain error: ${String(err && err.message || err)}`))
  }

  async function review(st, chunks, streamText) {
    if (st.closed) return
    try {
      let total = 0
      for (const c of chunks) total += c.length
      const pcm = new Float32Array(total)
      let off = 0
      for (const c of chunks) { pcm.set(c, off); off += c.length }
      if (pcm.length === 0) return
      const wav = wavFromFloats(pcm, 16000)
      const svc = (() => { try { return ctx.get('speechToText') } catch { return null } })()
      if (!svc) throw new Error('speechToText 服务不可用')
      const spec = svc.resolve({ audio: wav, providerId: cfg.providerId, language: cfg.language })
      const out = await svc.transcribe(spec, AbortSignal.timeout(cfg.reviewTimeoutMs))
      const text = cleanCjk(out && out.text || '')
      if (!text) { log(`[${st.id}] review empty; dropped (streaming had: ${streamText.slice(0, 60)})`); return }
      if (st.closed) return
      st.finals.push({ id: ++finalSeq, text, at: Date.now() })
      log(`[${st.id}] final#${finalSeq}: ${text}`)
    } catch (err) {
      log(`[${st.id}] review failed (dropped): ${String(err && err.message || err)}`)
    }
  }

  function feed(st, f32) {
    if (st.closed) return
    st.audio.push(f32)
    st.buffered += f32.length
    st.total += f32.length
    st.stream.acceptWaveform({ samples: f32, sampleRate: 16000 })
    while (recognizer.isReady(st.stream)) recognizer.decode(st.stream)
    const partial = cleanCjk(recognizer.getResult(st.stream).text || '')
    if (partial) st.partial = partial
    st.vad.acceptWaveform(f32)
    let ended = false
    let guard = 0
    while (!st.vad.isEmpty() && guard++ < 8) {
      try { st.vad.front(false) } catch {}
      try { st.vad.pop() } catch {}
      ended = true
    }
    if (ended) finalize(st)
  }

  const openHandler = async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const body = await readJson(req)
      const id = String(body.id || '')
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) return sendJson(res, 400, { ok: false, error: 'bad id' })
      // drop idle streams
      const now = Date.now()
      for (const st of [...sessions.values()]) if (now - st.lastAt > 10 * 60 * 1000) destroy(st, 'idle')
      let st = sessions.get(id)
      if (!st) {
        const sherpa = getSherpa()
        const rec = getRecognizer()
        const vad = new sherpa.Vad({
          sileroVad: {
            model: cfg.vadModel,
            threshold: cfg.threshold,
            minSilenceDuration: cfg.minSilenceSeconds,
            minSpeechDuration: cfg.minSpeechSeconds,
            windowSize: 512,
            maxSpeechDuration: cfg.maxSpeechSeconds,
          },
          sampleRate: 16000,
          numThreads: 1,
          provider: 'cpu',
          debug: 0,
        }, 30)
        st = {
          id,
          stream: rec.createStream(),
          vad,
          partial: '',
          finals: [],
          audio: [],
          buffered: 0,
          total: 0,
          closed: false,
          reviewChain: Promise.resolve(),
          createdAt: now,
          lastAt: now,
        }
        sessions.set(id, st)
        log(`[${id}] open #${++openSeq}`)
      } else {
        st.lastAt = now
      }
      sendJson(res, 200, { ok: true, id })
    } catch (err) {
      const message = String(err && err.message || err)
      log(`open failed: ${message}`)
      sendJson(res, 500, { ok: false, error: message })
    }
  }

  const audioHandler = async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const u = new URL(req.url || '/', 'http://localhost')
      const id = String(u.searchParams.get('id') || '')
      const st = sessions.get(id)
      if (!st || st.closed) {
        return sendJson(res, 404, { ok: false, error: '识别流不在（请重新开启）', gone: true })
      }
      const buf = await readRaw(req, MAX_BODY)
      st.lastAt = Date.now()
      if (buf.length >= 2) {
        const n = Math.floor(buf.length / 2)
        const f32 = new Float32Array(n)
        for (let i = 0; i < n; i++) f32[i] = buf.readInt16LE(i * 2) / 32768
        feed(st, f32)
      }
      const finals = st.finals.splice(0)
      sendJson(res, 200, { ok: true, partial: st.partial, finals, samples: st.total })
    } catch (err) {
      const message = String(err && err.message || err)
      log(`audio failed: ${message}`)
      sendJson(res, 500, { ok: false, error: message })
    }
  }

  const closeHandler = async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const body = await readJson(req)
      const st = sessions.get(String(body.id || ''))
      if (st) destroy(st, 'client')
      sendJson(res, 200, { ok: true })
    } catch (err) {
      sendJson(res, 400, { ok: false, error: String(err && err.message || err) })
    }
  }

  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: OPEN, handler: openHandler }))
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: AUDIO, handler: audioHandler }))
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: CLOSE, handler: closeHandler }))
  ctx.effect(() => () => { for (const st of [...sessions.values()]) destroy(st, 'dispose') })
  log('voice-realtime host applied')
}
