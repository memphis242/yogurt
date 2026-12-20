import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { DictationView } from '../../../shared/dictation'
import { t } from '../../../shared/i18n'
import { LoaderCircle } from '../components/Icons'
import { LevelBars } from '../components/LevelBars'

const RATE = 16000

/**
 * Send microphone audio to main in small 16 kHz mono chunks from the start of capture, including speech over the start cue.
 */
async function openMic(signal: AbortSignal): Promise<void> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true } })
  const stopTracks = () => { for (const track of stream.getTracks()) track.stop() }
  if (signal.aborted) { stopTracks(); return }
  signal.addEventListener('abort', stopTracks, { once: true })
  const ctx = new AudioContext({ sampleRate: RATE })
  signal.addEventListener('abort', () => { void ctx.close() }, { once: true })
  const source = ctx.createMediaStreamSource(stream)
  // 1024 samples: 64 ms a piece, for a responsive level meter
  const node = ctx.createScriptProcessor(1024, 1, 1)
  node.onaudioprocess = (e) => {
    const samples = new Float32Array(e.inputBuffer.getChannelData(0))
    window.yogurt.dictation.audio(samples, performance.timeOrigin + performance.now() - samples.length * 1000 / RATE)
  }
  source.connect(node); node.connect(ctx.destination)
  signal.addEventListener('abort', () => { node.disconnect(); source.disconnect() }, { once: true })
}

/** The dictation pill: the recording meter and microphone for the current dictation */
export function Dictation() {
  const [view, setView] = useState<DictationView>({ state: 'hidden' })
  useEffect(() => window.yogurt.dictation.onView(setView), [])
  useEffect(() => {
    let mic: AbortController | undefined
    const off = window.yogurt.dictation.onListen((on) => {
      if (!on) { mic?.abort(); mic = undefined; return }
      if (mic) return
      const current = mic = new AbortController()
      void openMic(current.signal).catch((error: unknown) => {
        if (current.signal.aborted) return
        current.abort(); mic = undefined
        window.yogurt.dictation.micError(error instanceof DOMException && ['NotAllowedError', 'SecurityError'].includes(error.name))
      })
    })
    return () => { off(); mic?.abort() }
  }, [])

  // The native window hides; keep its resting capsule painted for the next press.
  return <DictationPill view={view.state === 'hidden' ? { state: 'starting' } : view} />
}

export function DictationPill({ view, illustration = false }: { view: DictationView; illustration?: boolean }) {
  const stage = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (view.state !== 'error' || !stage.current) return
    const el = stage.current
    const observer = new ResizeObserver(() => {
      const { width, height } = el.getBoundingClientRect()
      window.yogurt.dictation.size(view.problem, width, height)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [view])
  // "Show what you're saying": the words stay through finishing, where they fade before the pill shrinks back
  const kept = useRef<{ words: string; held: number; paused?: boolean } | undefined>(undefined)
  if (view.state === 'listening') kept.current = view.words === undefined ? undefined : { words: view.words, held: view.held ?? 0, paused: view.paused }
  else if (view.state !== 'finishing' && view.state !== 'pasting') kept.current = undefined
  const live = kept.current
  const capsule = useRef<HTMLDivElement>(null), track = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const pill = capsule.current, line = track.current
    if (!pill) return
    if (!line || view.state !== 'listening') { pill.style.width = ''; return }
    // As wide as the words, up to 360: 53 around them (the meter, the padding, the border) and 25 for the dots, which
    // leave their place in a pause.
    const words = line.getBoundingClientRect().width, dots = live?.paused ? 0 : 25
    const available = illustration ? stage.current!.clientWidth : window.innerWidth
    const width = Math.min(360, available - 20, Math.ceil(53 + words + dots))
    pill.style.width = `${width}px`
    // Past that, the oldest words slide out under the fade and the newest stay in view.
    const over = Math.max(0, words - (width - 53 - dots))
    line.style.transform = `translateX(${getComputedStyle(line).direction === 'rtl' ? over : -over}px)`
    line.parentElement!.dataset.over = String(over > 0)
  }, [illustration, live?.words, live?.paused, view.state])
  // The pill's own window passes clicks through to the app under it except on the capsule (main/dictation checks the
  // cursor against where the capsule is), and a press on the capsule drags the window until it is let go.
  useEffect(() => {
    const pill = capsule.current
    if (illustration || !pill) return
    const tell = () => { const r = pill.getBoundingClientRect(); window.yogurt.dictation.capsule({ x: r.left, y: r.top, width: r.width, height: r.height }) }
    const seen = new ResizeObserver(tell)
    seen.observe(pill); tell()
    const down = (e: PointerEvent) => {
      if (e.button !== 0 || (e.target as Element).closest('button')) return
      // a drag, not the start of a text selection
      e.preventDefault()
      window.yogurt.dictation.drag(true)
      const up = () => { window.yogurt.dictation.drag(false); window.removeEventListener('pointerup', up); window.removeEventListener('blur', up) }
      window.addEventListener('pointerup', up); window.addEventListener('blur', up)
    }
    pill.addEventListener('pointerdown', down)
    return () => { seen.disconnect(); pill.removeEventListener('pointerdown', down) }
  }, [illustration, view.state === 'hidden'])
  if (view.state === 'hidden') return null
  const note = view.state === 'error' ? {
    'microphone-blocked': t('Allow microphone access to dictate.'),
    'microphone-device': t('Check your microphone and try again.'),
    model: t('Finish speech model setup in Yogurt.'),
    clipboard: t('Couldn’t copy. Try again.'),
    read: t("Couldn't hear that. Try again."),
  }[view.problem] : undefined
  return <div className="dictation-stage" ref={stage} style={view.state === 'error' ? { maxWidth: view.maxWidth } : undefined}>
    <div className="widget-pill dictation-capsule" ref={capsule} data-testid="dictation-pill" data-state={view.state} data-live={live ? '' : undefined} data-paused={live?.words && live.paused ? '' : undefined} data-illustration={illustration || undefined} role="status"
      aria-label={note || view.state === 'starting' ? undefined : view.state === 'loading' ? t('Loading…') : view.state === 'listening' ? t('Listening…') : t('Finishing…')}>
      {note
        ? <p className="dictation-note" data-testid="dictation-note">{note}</p>
        : <span className="dictation-meter" aria-hidden="true">
            {/* the speech model is still loading: a spinner, not bars that look like it isn't hearing */}
            {view.state !== 'loading' && <LevelBars testId="dictation-wave" source={illustration ? 'illustration' : 'dictation'} height={16}
              paused={view.state === 'starting' || (illustration && live?.paused)} stillBars={illustration} />}
            {view.state !== 'listening' && view.state !== 'starting' && <LoaderCircle size={14} data-testid={view.state === 'loading' ? 'dictation-loading' : undefined} className="animate-spin motion-reduce:animate-none" />}
          </span>}
      {live?.words && <span className="dictation-live" data-testid="dictation-words" dir="auto" aria-hidden="true">
        <span className="dictation-line"><span className="dictation-track" ref={track}>
          <span>{live.words.slice(0, live.held)}</span><span className="dictation-burst" key={live.words}>{live.words.slice(live.held)}</span>
        </span></span>
        <span className="live-dots"><i /><i /><i /></span>
      </span>}
      {view.state === 'error' && view.problem === 'microphone-blocked' && <button className="dictation-pill-action" onClick={() => { void window.yogurt.permissions.open('mic') }}>{t('Open Settings')}</button>}
      {view.state === 'error' && view.problem === 'model' && <button className="dictation-pill-action" onClick={() => window.yogurt.nav.go('')}>{t('Open Yogurt')}</button>}
    </div>
  </div>
}
