/**
 * voice-realtime — Client half.
 *
 * Lives in the composer dock (session-scoped slot) without painting anything
 * there. It listens for hover on the official voice-input microphone
 * ("听写"), shows a small card "语音实时输入" + switch above it, and when the
 * switch is on:
 *   - captures the microphone in 16 kHz mono PCM chunks and posts them to the
 *     Host half (streaming partial text comes back on every chunk);
 *   - writes the partial into the composer draft via inputActions.setDraft;
 *   - when the Host returns a reviewed final sentence, sets the draft to it
 *     and dispatches a synthetic Enter keydown on the Lexical editor, so the
 *     submit goes through the official keyboard path (busyEnter = steer).
 */
window.__ModuleLoader__.load({
  id: 'voice-realtime',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef } = React

    const API = '/voice-realtime/api'
    const OPEN = API + '/open'
    const AUDIO = API + '/audio'
    const CLOSE = API + '/close'
    const HIDE_DELAY = 2000

    let state = null
    let live = { sid: null, input: null, actions: null }
    let enabled = false
    let busy = false
    let hint = ''
    let activeId = ''
    let media = null
    let chain = Promise.resolve()
    let finals = []
    let latestPartial = ''
    let lastApplied = ''
    let sending = false
    let sendingSince = 0
    let errors = 0
    let hideTimer = 0
    let hintTimer = 0
    let token = 0

    function shortErr(err) {
      const m = String((err && err.message) || err || '出错了')
      return m.length > 22 ? m.slice(0, 22) + '…' : m
    }

    function paint() {
      if (!state) return
      const on = enabled
      state.labelEl.textContent = hint || '语音实时输入'
      state.labelEl.style.color = hint ? '#fbbf24' : '#fff'
      state.labelEl.style.opacity = busy ? '0.75' : '1'
      state.swEl.style.background = on ? '#22c55e' : (busy ? '#4b5563' : '#6b7280')
      state.swEl.style.cursor = busy ? 'default' : 'pointer'
      state.knobEl.style.left = on ? '14px' : '2px'
      state.swEl.setAttribute('aria-checked', on ? 'true' : 'false')
      state.dotEl.style.display = on ? 'block' : 'none'
    }

    function flashHint(text, ms) {
      hint = text
      paint()
      clearTimeout(hintTimer)
      hintTimer = setTimeout(() => { hint = ''; paint() }, ms || 2600)
    }

    function findAnchor() {
      if (!state) return null
      let card = state.card
      if (!card || !card.isConnected) card = (state.card = document.querySelector('[data-composer-card]'))
      if (!card) return null
      return card.querySelector('[class*="triggerAnchor"]') || card.querySelector('button[aria-label="开始录音"]')
    }

    function bindAnchor(next) {
      if (state.anchor === next) return
      if (state.anchor) {
        state.anchor.removeEventListener('pointerenter', onAnchorEnter)
        state.anchor.removeEventListener('pointerleave', onAnchorLeave)
        state.anchor.removeEventListener('click', onAnchorClick, true)
      }
      state.anchor = next
      if (next) {
        next.addEventListener('pointerenter', onAnchorEnter)
        next.addEventListener('pointerleave', onAnchorLeave)
        next.addEventListener('click', onAnchorClick, true)
      }
    }

    function onAnchorEnter() {
      if (!state) return
      clearTimeout(hideTimer)
      state.open = true
      state.rect = state.anchor ? state.anchor.getBoundingClientRect() : null
      state.cardEl.style.display = 'flex'
      positionCard()
      hideTips()
    }
    function onAnchorLeave() { scheduleHide() }
    function onAnchorClick(e) {
      if (!enabled) return
      e.preventDefault()
      e.stopPropagation()
      if (e.stopImmediatePropagation) e.stopImmediatePropagation()
    }
    function scheduleHide() {
      clearTimeout(hideTimer)
      hideTimer = setTimeout(hideCard, HIDE_DELAY)
    }
    function hideCard() {
      if (!state) return
      state.open = false
      state.cardEl.style.display = 'none'
    }

    function hideTips() {
      const tips = document.querySelectorAll('[role="tooltip"]')
      for (const el of tips) {
        if (!(el.textContent || '').trim().startsWith('听写')) continue
        if (el.style.display !== 'none') el.style.display = 'none'
      }
    }

    function positionCard() {
      if (!state || !state.cardEl || state.cardEl.style.display === 'none') return
      const c = state.cardEl
      const r = (state.anchor && state.anchor.isConnected) ? state.anchor.getBoundingClientRect() : state.rect
      if (!r || !r.width) return
      state.rect = r
      const w = c.offsetWidth || 180
      const hh = c.offsetHeight || 34
      let left = Math.round(r.right - w)
      left = Math.max(8, Math.min(left, (window.innerWidth || 1200) - w - 8))
      let top = Math.round(r.top - hh - 10)
      if (top < 8) top = Math.round(r.bottom + 10)
      c.style.left = left + 'px'
      c.style.top = top + 'px'
    }

    function positionDot() {
      if (!state || !state.dotEl) return
      if (state.dotEl.style.display === 'none') return
      const a = state.anchor
      if (!a || !a.isConnected) return
      const r = a.getBoundingClientRect()
      state.dotEl.style.left = Math.round(r.right - 9) + 'px'
      state.dotEl.style.top = Math.round(r.top + 1) + 'px'
    }

    function tick() {
      if (!state) return
      if (live.sid === state.sessionId) {
        state.input = live.input
        state.actions = live.actions
      }
      const a = findAnchor()
      if (a !== state.anchor) {
        bindAnchor(a)
        if (!a && state.open) hideCard()
      }
      if (state.open) {
        hideTips()
        positionCard()
      }
      if (enabled) positionDot()
      if (enabled && sending) {
        const inp = state.input
        if (inp && inp.phase === 'plain' && (inp.draft === '' || inp.draft == null)) {
          sending = false
          lastApplied = ''
          pump()
        } else if (Date.now() - sendingSince > 8000) {
          sending = false
          flashHint('没发出去，字已留在输入框', 3200)
        }
      }
    }

    function onTick(j) {
      if (!j || typeof j !== 'object') return
      if (typeof j.partial === 'string') latestPartial = j.partial
      if (Array.isArray(j.finals) && j.finals.length) finals.push(...j.finals)
      pump()
    }

    function pump() {
      if (!enabled || sending || !state) return
      const inp = state.input
      const act = state.actions
      if (!inp || !act || !act.setDraft) return
      if (finals.length) {
        const f = finals.shift()
        if (!f || !f.text) { pump(); return }
        sending = true
        sendingSince = Date.now()
        lastApplied = f.text
        try { act.setDraft(f.text) } catch (e) { sending = false; return }
        const card = state.card
        const el = card && card.querySelector('[contenteditable="true"]')
        if (!el) {
          sending = false
          flashHint('找不到输入框', 2600)
          return
        }
        setTimeout(() => {
          if (!enabled || !sending) return
          try {
            el.focus()
            el.dispatchEvent(new KeyboardEvent('keydown', {
              key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
              bubbles: true, cancelable: true,
            }))
          } catch (e) {}
        }, 45)
        return
      }
      const p = latestPartial || ''
      const cur = inp.draft || ''
      if (p === cur) { if (p) lastApplied = p; return }
      if (p === '') {
        if (cur && cur === lastApplied) {
          try { act.setDraft('') } catch (e) {}
          lastApplied = ''
        }
        return
      }
      if (cur === '' || cur === lastApplied) {
        try { act.setDraft(p) } catch (e) { return }
        lastApplied = p
      }
    }

    function stopCapture() {
      const m = media
      media = null
      if (!m) return
      try { m.proc.disconnect() } catch (e) {}
      try { m.sink.disconnect() } catch (e) {}
      try { m.src.disconnect() } catch (e) {}
      try { m.stream.getTracks().forEach((t) => t.stop()) } catch (e) {}
      try { m.ac.close() } catch (e) {}
    }

    async function startCapture(sid) {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
      const AC = window.AudioContext || window.webkitAudioContext
      const ac = new AC({ sampleRate: 16000 })
      try { await ac.resume() } catch (e) {}
      const src = ac.createMediaStreamSource(stream)
      const proc = ac.createScriptProcessor(2048, 1, 1)
      const sink = ac.createGain()
      sink.gain.value = 0
      proc.onaudioprocess = (ev) => {
        if (!enabled || activeId !== sid) return
        let d = ev.inputBuffer.getChannelData(0)
        const rate = ev.inputBuffer.sampleRate || ac.sampleRate || 16000
        if (rate !== 16000) {
          const n = Math.max(1, Math.round(d.length * 16000 / rate))
          const out = new Float32Array(n)
          for (let i = 0; i < n; i++) out[i] = d[Math.min(d.length - 1, Math.floor(i * rate / 16000))]
          d = out
        }
        const pcm = new Int16Array(d.length)
        for (let i = 0; i < d.length; i++) {
          const v = Math.max(-1, Math.min(1, d[i]))
          pcm[i] = v < 0 ? v * 32768 : v * 32767
        }
        sendChunk(sid, pcm.buffer)
      }
      src.connect(proc)
      proc.connect(sink)
      sink.connect(ac.destination)
      return { stream, ac, src, proc, sink }
    }

    function sendChunk(sid, buffer) {
      chain = chain.then(async () => {
        if (!enabled || activeId !== sid) return
        const r = await fetch(AUDIO + '?id=' + encodeURIComponent(sid), {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: buffer,
        })
        const j = await r.json().catch(() => ({}))
        if (!j.ok) {
          const err = new Error(j.error || ('audio ' + r.status))
          err.gone = !!j.gone
          throw err
        }
        errors = 0
        onTick(j)
      }).catch((err) => {
        errors++
        if (errors >= 3) {
          const wasGone = err && err.gone
          disable()
          flashHint(wasGone ? '识别流断了，请重新开启' : '语音识别流出错', 3200)
        }
      })
    }

    async function enable() {
      if (busy || enabled) return
      const my = token
      busy = true
      hint = '正在开启…'
      paint()
      const sid = 'vr_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('页面不支持麦克风')
        const r = await fetch(OPEN, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: sid }),
        })
        const j = await r.json().catch(() => ({}))
        if (!j.ok) throw new Error(j.error || ('open ' + r.status))
        if (my !== token) {
          fetch(CLOSE, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: sid }) }).catch(() => {})
          return
        }
        const m = await startCapture(sid)
        media = m
        if (my !== token) {
          stopCapture()
          fetch(CLOSE, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: sid }) }).catch(() => {})
          return
        }
        activeId = sid
        chain = Promise.resolve()
        finals = []
        latestPartial = ''
        lastApplied = ''
        sending = false
        errors = 0
        enabled = true
        hint = ''
      } catch (err) {
        enabled = false
        if (my === token) flashHint(shortErr(err), 3200)
        try { fetch(CLOSE, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: sid }) }) } catch (e) {}
      } finally {
        busy = false
        if (my === token) paint()
      }
    }

    function disable() {
      const sid = activeId
      enabled = false
      sending = false
      activeId = ''
      finals = []
      latestPartial = ''
      lastApplied = ''
      stopCapture()
      if (sid) {
        try {
          fetch(CLOSE, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: sid }),
          })
        } catch (e) {}
      }
      hint = ''
      paint()
    }

    function toggle() {
      if (busy) return
      if (enabled) disable()
      else enable()
    }

    function buildCard() {
      const card = document.createElement('div')
      card.setAttribute('data-voice-realtime-card', '1')
      card.style.cssText = [
        'position:fixed', 'display:none', 'z-index:2147483002', 'box-sizing:border-box',
        'align-items:center', 'gap:10px', 'background:#1f2124', 'color:#fff',
        'border-radius:10px', 'padding:6px 10px', 'font:13px/1.3 system-ui,-apple-system,"Segoe UI",sans-serif',
        'box-shadow:0 6px 20px rgba(0,0,0,.28)', 'white-space:nowrap', 'user-select:none',
      ].join(';')
      const label = document.createElement('span')
      label.textContent = '语音实时输入'
      const sw = document.createElement('button')
      sw.type = 'button'
      sw.setAttribute('role', 'switch')
      sw.setAttribute('aria-label', '语音实时输入开关')
      sw.style.cssText = [
        'position:relative', 'width:30px', 'height:18px', 'border-radius:9px', 'border:none', 'padding:0',
        'cursor:pointer', 'background:#6b7280', 'transition:background .15s', 'flex:none', 'outline:none',
      ].join(';')
      const knob = document.createElement('span')
      knob.style.cssText = [
        'position:absolute', 'top:2px', 'left:2px', 'width:14px', 'height:14px', 'border-radius:7px',
        'background:#fff', 'transition:left .15s', 'box-shadow:0 1px 2px rgba(0,0,0,.35)',
      ].join(';')
      sw.appendChild(knob)
      sw.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        toggle()
      })
      sw.addEventListener('pointerdown', (e) => e.stopPropagation())
      card.appendChild(label)
      card.appendChild(sw)
      card.addEventListener('pointerenter', () => clearTimeout(hideTimer))
      card.addEventListener('pointerleave', () => scheduleHide())
      document.body.appendChild(card)
      const dot = document.createElement('span')
      dot.style.cssText = [
        'position:fixed', 'display:none', 'width:8px', 'height:8px', 'border-radius:50%', 'background:#22c55e',
        'box-shadow:0 0 0 1.5px #fff', 'z-index:2147483001', 'pointer-events:none',
      ].join(';')
      document.body.appendChild(dot)
      return { card, label, sw, knob, dot }
    }

    function attach(sessionId, hostEl) {
      detach()
      token++
      const built = buildCard()
      let card = hostEl && hostEl.closest ? hostEl.closest('[data-composer-card]') : null
      if (!card) card = document.querySelector('[data-composer-card]')
      state = {
        sessionId,
        card,
        anchor: null,
        cardEl: built.card,
        labelEl: built.label,
        swEl: built.sw,
        knobEl: built.knob,
        dotEl: built.dot,
        open: false,
        input: live.sid === sessionId ? live.input : null,
        actions: live.sid === sessionId ? live.actions : null,
        poll: 0,
      }
      state.poll = setInterval(tick, 80)
      paint()
      return function cleanup() { if (state && state.sessionId === sessionId) detach() }
    }

    function detach() {
      token++
      if (state) {
        bindAnchor(null)
        clearInterval(state.poll)
        try { state.cardEl.remove() } catch (e) {}
        try { state.dotEl.remove() } catch (e) {}
        state = null
      }
      clearTimeout(hideTimer)
      clearTimeout(hintTimer)
      if (enabled || activeId) disable()
      busy = false
      hint = ''
    }

    function VoiceRealtimeDock(props) {
      const hostRef = useRef(null)
      const useInput = props.useInput
      const input = typeof useInput === 'function' ? useInput((s) => s) : null
      live = { sid: props.sessionId, input, actions: props.inputActions }
      if (state && state.sessionId === props.sessionId) {
        state.input = input
        state.actions = props.inputActions
      }
      useEffect(() => {
        if (!hostRef.current) return undefined
        return attach(props.sessionId, hostRef.current)
      }, [props.sessionId])
      return h('span', {
        ref: hostRef,
        'data-voice-realtime-host': '1',
        style: { display: 'none' },
      })
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register({ name: 'conversation.composer.dock', id: 'voice-realtime' }, VoiceRealtimeDock),
        )
      },
    }
  },
})
