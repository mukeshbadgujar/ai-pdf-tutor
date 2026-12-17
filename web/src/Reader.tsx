import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ask, explain, getDoc, type Doc, type Lang, type Turn, type Voice } from './api'
import { Contents } from './Contents'
import { findPlace, savedPosition } from './Library'
import { prepare, readingLang, Speaker, type Range } from './speaker'

type Mode = 'both' | 'explain' | 'read'
type Phase = 'idle' | 'reading' | 'thinking' | 'explaining'
type Settings = { mode: Mode; lang: Lang; voice: Voice; rate: number; zoom: number; contents: boolean }

const DEFAULTS: Settings = { mode: 'both', lang: 'en', voice: 'natural-female', rate: 1, zoom: 1, contents: true }
function loadSettings(): Settings {
  const s = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('settings') ?? '{}') }
  if (!s.voice.includes('-')) s.voice = `natural-${s.voice}` // saved before the natural voices existed
  return s
}
const clampZoom = (z: number) => Math.min(4, Math.max(0.5, Math.round(z * 100) / 100))

const Recognition = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition

type Spoken = { where: 'text' | 'explanation' | 'answer'; range: Range } | null

/** Text in three shades: already said, being said, still to come. */
function Follow({ text, range }: { text: string; range?: Range }) {
  const word = useRef<HTMLElement>(null)
  useEffect(() => { word.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }) }, [range])
  if (!range) return text
  return <><span className="said">{text.slice(0, range[0])}</span><mark className="saying" ref={word}>{text.slice(...range)}</mark>{text.slice(range[1])}</>
}

export function Reader({ id, onClose }: { id: string; onClose: () => void }) {
  const [doc, setDoc] = useState<Doc | null>(null)
  const [index, setIndex] = useState(() => savedPosition(id))
  const [playing, setPlaying] = useState(false)
  const [phase, setPhase] = useState<Phase>('idle')
  const [explanation, setExplanation] = useState('')
  const [settings, setSettings] = useState(loadSettings)
  const [turns, setTurns] = useState<(Turn & { part: number })[]>([])
  const [answering, setAnswering] = useState(false)
  const [listening, setListening] = useState(false)
  const [spoken, setSpoken] = useState<Spoken>(null)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')

  const reader = useRef(new Speaker()).current
  const answerer = useRef(new Speaker()).current
  const run = useRef(0) // a newer run cancels the older one
  const active = useRef(false) // a run exists, maybe paused
  const asking = useRef<AbortController | null>(null)
  const recognition = useRef<any>(null)
  const resumeAfter = useRef(false)
  const explained = useRef(new Map<string, Promise<string>>()).current
  const latest = useRef(settings)
  latest.current = settings
  const input = useRef<HTMLInputElement>(null)
  const log = useRef<HTMLDivElement>(null)
  const pages = useRef<HTMLElement>(null)

  useEffect(() => { getDoc(id).then((d) => { setIndex(findPlace(id, d.chunks)); setDoc(d) }).catch((e) => setError(e.message)) }, [id])
  useEffect(() => () => {
    run.current++
    reader.stop()
    answerer.stop()
    asking.current?.abort()
    recognition.current?.abort()
  }, [])

  useEffect(() => {
    localStorage.setItem('settings', JSON.stringify(settings))
    reader.setRate(settings.rate)
    answerer.setRate(settings.rate)
  }, [settings])

  useEffect(() => {
    if (!doc) return
    localStorage.setItem(`position:${id}`, String(index))
    localStorage.setItem(`place:${id}`, doc.chunks[index].text.slice(0, 60))
    document.querySelector('.hit.active')?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [index, doc])

  // Keep the same spot in view when the page gets bigger or smaller.
  const { zoom } = settings
  const shownZoom = useRef(zoom)
  useLayoutEffect(() => {
    const el = pages.current
    if (!el || shownZoom.current === zoom) return
    const by = zoom / shownZoom.current
    shownZoom.current = zoom
    el.scrollTop = (el.scrollTop + el.clientHeight / 2) * by - el.clientHeight / 2
    el.scrollLeft = (el.scrollLeft + el.clientWidth / 2) * by - el.clientWidth / 2
  }, [zoom])
  const setZoom = (next: (z: number) => number) => setSettings((s) => ({ ...s, zoom: clampZoom(next(s.zoom)) }))

  // Trackpad pinch arrives as a wheel event with ctrlKey set.
  useEffect(() => {
    const el = pages.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      setZoom((z) => z * Math.exp(-Math.max(-30, Math.min(30, e.deltaY)) / 100))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [doc])

  useEffect(() => { log.current?.scrollTo({ top: log.current.scrollHeight }) }, [turns.length])
  useEffect(() => { log.current?.scrollTo({ top: 0 }) }, [index])

  const getExplanation = useCallback((i: number, lang: Lang) => {
    const key = `${i}:${lang}`
    if (!explained.has(key)) {
      const p = explain(id, i, lang)
      p.catch(() => explained.delete(key)) // allow a retry
      explained.set(key, p)
    }
    return explained.get(key)!
  }, [id])

  // Diagrams are never read out, and a table only when nothing will explain it.
  const willRead = ({ chunks }: Doc, i: number, mode: Mode) =>
    chunks[i].kind === 'heading' || (chunks[i].kind === 'text' && mode !== 'explain') || (chunks[i].kind === 'table' && mode === 'read')
  const willExplain = (d: Doc, i: number, mode: Mode) => mode !== 'read' && d.chunks[i].kind !== 'heading'

  // One after the other, because each explanation carries on from the one before.
  async function prefetch(d: Doc, from: number) {
    const { mode, lang, voice } = latest.current
    for (let i = from; i < Math.min(from + 2, d.chunks.length); i++) {
      if (willRead(d, i, mode)) prepare(d.chunks[i].text, readingLang(d.chunks[i].text, lang), voice)
      if (willExplain(d, i, mode)) await getExplanation(i, lang).then((t) => prepare(t, lang, voice), () => {})
    }
  }

  function halt() {
    run.current++
    active.current = false
    reader.stop()
    setPlaying(false)
    setPhase('idle')
    setSpoken(null)
  }

  async function playFrom(start: number) {
    if (!doc) return
    hush()
    const me = ++run.current
    const current = () => run.current === me
    reader.stop()
    active.current = true
    setPlaying(true)
    setError('')
    try {
      for (let i = start; i < doc.chunks.length; i++) {
        const { mode, lang, voice } = latest.current
        setIndex(i)
        setExplanation('')
        const explaining = willExplain(doc, i, mode) ? getExplanation(i, lang) : null
        explaining?.then((t) => { prepare(t, lang, voice); if (current()) prefetch(doc, i + 1) }, () => {})
        if (!explaining) prefetch(doc, i + 1)
        if (willRead(doc, i, mode)) {
          setPhase('reading')
          await reader.speak(doc.chunks[i].text, readingLang(doc.chunks[i].text, lang), voice,
            (range) => setSpoken({ where: 'text', range }))
          setSpoken(null)
          if (!current()) return
        }
        if (explaining) {
          setPhase('thinking')
          const text = await explaining
          if (!current()) return
          setExplanation(text)
          setPhase('explaining')
          await reader.speak(text, lang, voice, (range) => setSpoken({ where: 'explanation', range }))
          setSpoken(null)
          if (!current()) return
        }
      }
      halt()
    } catch (e) {
      if (!current()) return
      halt()
      setError((e as Error).message)
    }
  }

  function pause() {
    reader.pause()
    setPlaying(false)
  }
  function play() {
    hush()
    if (active.current) {
      reader.resume()
      setPlaying(true)
    } else playFrom(index)
  }
  const toggle = () => (playing ? pause() : play())

  function jump(i: number) {
    if (!doc || i < 0 || i >= doc.chunks.length) return
    if (playing || resumeAfter.current) return void playFrom(i)
    halt()
    hush()
    setIndex(i)
    setExplanation('')
  }

  function change(patch: Partial<Settings>) {
    setSettings({ ...settings, ...patch })
    latest.current = { ...settings, ...patch }
    if (patch.rate) return
    if (playing) playFrom(index)
    else halt()
  }

  /** Stop any answer or microphone without resuming the lesson. */
  function hush() {
    resumeAfter.current = false
    asking.current?.abort()
    asking.current = null
    answerer.stop()
    recognition.current?.abort()
    setAnswering(false)
    setListening(false)
    setSpoken((s) => (s?.where === 'answer' ? null : s))
  }

  /** Hold the lesson while the student asks; remember to carry on afterwards. */
  function interrupt() {
    const wasPlaying = playing || resumeAfter.current
    hush()
    if (playing) pause()
    resumeAfter.current = wasPlaying
  }

  async function submit(text: string, row?: { label: string; ask: string }) {
    const question = row?.label ?? text.trim()
    if (!question) return
    interrupt()
    const control = (asking.current = new AbortController())
    const { lang, voice } = latest.current
    const past = turns.filter((t) => t.answer)
    const show = (answer: string) => setTurns([...past, { question, answer, part: index }])
    show('')
    setDraft('')
    setError('')
    setAnswering(true)

    // Speak each sentence as soon as it is written, instead of waiting for the whole answer.
    let spokenTo = 0
    let queue = Promise.resolve()
    const say = (full: string, last: boolean) => {
      for (;;) {
        const rest = full.slice(spokenTo)
        const end = rest.search(/[.!?।](\s|$)/)
        const cut = end >= 0 && (last || /\s/.test(rest[end + 1] ?? '')) ? end + 1 : last ? rest.length : 0
        if (!cut) return
        const sentence = rest.slice(0, cut)
        const offset = spokenTo
        spokenTo += cut
        if (sentence.trim()) {
          prepare(sentence, lang, voice)
          queue = queue.then(() => (control.signal.aborted ? undefined : answerer.speak(sentence, lang, voice,
            ([a, b]) => setSpoken({ where: 'answer', range: [offset + a, offset + b] }))))
        }
      }
    }
    try {
      const full = await ask(id, { chunk: index, question: row?.ask ?? question, lang, learn: !row }, control.signal, (t) => { show(t); say(t, false) })
      if (!full.trim()) throw new Error('The AI model returned an empty answer. Try asking again.')
      say(full, true)
      await queue
      if (control.signal.aborted) return
      setAnswering(false)
      explained.clear() // later explanations should use what was just learned about the student
      prefetch(doc!, index + 1)
      setSpoken(null)
      if (resumeAfter.current) play()
    } catch (e) {
      if (control.signal.aborted) return
      setAnswering(false)
      setTurns(past)
      if (!row) setDraft(question)
      setError((e as Error).message)
    }
  }

  const askRow = (row: string) =>
    submit('', { label: `This row: ${row.split(' | ')[0]}`, ask: `Explain only this row of the table, in easy words: "${row}"` })

  function listen() {
    if (listening) return recognition.current?.stop()
    if (!Recognition) return setError('Voice questions need Chrome, Edge or Safari. You can type instead.')
    interrupt()
    const r = (recognition.current = new Recognition())
    let heard = ''
    r.lang = { en: 'en-IN', hinglish: 'hi-IN', hi: 'hi-IN', mr: 'mr-IN' }[settings.lang]
    r.interimResults = true
    r.onresult = (e: any) => {
      heard = [...e.results].map((x: any) => x[0].transcript).join('')
      setDraft(heard)
    }
    r.onerror = (e: any) => {
      if (e.error === 'not-allowed') setError('Microphone is blocked. Allow it for this page in the browser address bar.')
      else if (e.error === 'network') setError('Voice typing needs internet. You can type instead.')
    }
    r.onend = () => {
      if (recognition.current !== r) return
      recognition.current = null
      setListening(false)
      if (heard) submit(heard)
      else if (resumeAfter.current) play()
    }
    const abort = r.abort.bind(r)
    r.abort = () => { recognition.current = null; abort() }
    r.start()
    setListening(true)
  }

  const toggleContents = () => setSettings((s) => ({ ...s, contents: !s.contents }))

  const keys = useRef<(e: KeyboardEvent) => void>(() => {})
  keys.current = (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || (e.target as HTMLElement).closest('input, select')) return
    const action = {
      ' ': toggle, ArrowRight: () => jump(index + 1), ArrowLeft: () => jump(index - 1),
      r: () => playFrom(index), '+': () => setZoom((z) => z * 1.2), '=': () => setZoom((z) => z * 1.2),
      '-': () => setZoom((z) => z / 1.2), '0': () => setZoom(() => 1), q: () => input.current?.focus(), m: listen, t: toggleContents,
    }[e.key]
    if (!action) return
    e.preventDefault()
    action()
  }
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e)
    addEventListener('keydown', on)
    return () => removeEventListener('keydown', on)
  }, [])

  const hit = useRef<(part: number, row: number) => void>(() => {})
  hit.current = (part, row) => (part === index && doc?.chunks[part].kind === 'table' ? askRow(doc.chunks[part].text.split('\n')[row]) : jump(part))
  // Remembered, so the pages are not drawn again for every spoken word.
  const pageView = useMemo(() => doc?.pages.map(([w, h], n) => (
        <div className="page" key={n} style={{ aspectRatio: `${w} / ${h}`, width: `${zoom * 100}%`, maxWidth: 900 * zoom }}>
          <img src={`/api/docs/${id}/pages/${n}.png?large=${zoom > 1.2}`} loading="lazy" alt={`Page ${n + 1}`} />
          {doc.chunks.map((c, i) => c.page === n && c.rects.map(([x0, y0, x1, y1], k) => (
            <div key={`${i}-${k}`} className={`hit ${i === index ? 'active' : ''} ${c.kind}`} onClick={() => hit.current(i, k)}
              style={{ left: `${x0 * 100}%`, top: `${y0 * 100}%`, width: `${(x1 - x0) * 100}%`, height: `${(y1 - y0) * 100}%` }} />
          )))}
        </div>
      )), [doc, id, index, zoom])

  if (!doc) return <main className="library"><p>{error || 'Opening…'}</p><button onClick={onClose}>Back to my notes</button></main>

  const showContents = settings.contents && doc.outline.length > 0
  const chunk = doc.chunks[index]
  const shown = turns.filter((t) => t.part === index) // answers stay with the part they were asked on
  const status = listening ? 'Listening to you…'
    : answering ? 'Answering you'
    : !playing ? (active.current ? 'Paused' : 'Ready')
    : { idle: 'Ready', reading: 'Reading', thinking: 'Thinking…', explaining: 'Explaining' }[phase]

  return (
    <div className={`reader ${showContents ? 'with-contents' : ''}`}>
      {showContents && <Contents outline={doc.outline} part={index} onJump={jump} />}
      <section className="document">
        <div className="toolbar">
          {doc.outline.length > 0 && (
            <button aria-pressed={showContents} title="Show or hide the topics (T)" onClick={toggleContents}>Topics</button>
          )}
          <label>Page <input key={chunk.page} defaultValue={chunk.page + 1} inputMode="numeric" aria-label="Go to page"
            onFocus={(e) => e.target.select()}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return
              const to = doc.chunks.findIndex((c) => c.page >= Number(e.currentTarget.value) - 1)
              if (to >= 0) jump(to)
              e.currentTarget.blur()
            }} /> of {doc.pages.length}</label>
          <span>
            <button onClick={() => setZoom((z) => z / 1.2)} aria-label="Zoom out" title="Zoom out (−)">−</button>
            <button onClick={() => setZoom(() => 1)} title="Fit width (0)">{Math.round(zoom * 100)}%</button>
            <button onClick={() => setZoom((z) => z * 1.2)} aria-label="Zoom in" title="Zoom in (+)">+</button>
          </span>
        </div>
      <section className="pages" aria-label="Document" ref={pages}>
        {pageView}
      </section>
      </section>

      <aside className="tutor">
        <header>
          <button className="quiet" onClick={onClose}>← My notes</button>
          <span title={doc.title}>{doc.title}</span>
        </header>

        <div className="talk" ref={log}>
          <p className={`status ${playing || answering || listening ? 'live' : ''}`} role="status">
            {status}<small>Page {chunk.page + 1} of {doc.pages.length}</small>
          </p>
          {chunk.path.length > 0 && <p className="path">{chunk.path.slice(-2).join(' › ')}</p>}
          {chunk.kind === 'diagram' ? <blockquote>Diagram, marked on the page</blockquote> : chunk.kind === 'code'
            ? <pre>{chunk.text}</pre>
            : <blockquote className={phase === 'reading' && playing ? 'now' : ''}><Follow text={chunk.text} range={spoken?.where === 'text' ? spoken.range : undefined} /></blockquote>}
          {chunk.kind === 'table' && <p className="path">Click a row on the page to hear only that row.</p>}
          {explanation
            ? <p className="explanation"><Follow text={explanation} range={spoken?.where === 'explanation' ? spoken.range : undefined} /></p>
            : !active.current && !shown.length && <p className="hint">Press play and listen. Stop me any time with a question.</p>}
          {shown.map((t, i) => (
            <div className="turn" key={i}>
              <p className="question">{t.question}</p>
              <p className="answer">
                {t.answer ? <Follow text={t.answer} range={spoken?.where === 'answer' && i === shown.length - 1 ? spoken.range : undefined} /> : 'Thinking…'}
              </p>
            </div>
          ))}
        </div>

        {error && <p className="error" role="alert">{error}</p>}

        <form className="ask" onSubmit={(e) => { e.preventDefault(); submit(draft) }}>
          <button type="button" className={`mic ${listening ? 'on' : ''}`} onClick={listen}
            aria-label={listening ? 'Stop listening' : 'Ask by voice'} title="Ask by voice (M)">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
            </svg>
          </button>
          <input ref={input} value={draft} placeholder="Ask anything, or say: make it simpler" aria-label="Your question"
            onFocus={() => playing && interrupt()} onChange={(e) => setDraft(e.target.value)}
            onBlur={(e) => { if (!e.relatedTarget && !draft.trim() && resumeAfter.current && !answering && !listening && !recognition.current) play() }}
            onKeyDown={(e) => e.key === 'Escape' && e.currentTarget.blur()} />
          {answering
            ? <button type="button" onClick={() => { const go = resumeAfter.current; hush(); if (go) play() }}>Skip</button>
            : <button disabled={!draft.trim()}>Ask</button>}
        </form>

        <div className="controls">
          <button onClick={() => jump(index - 1)} disabled={!index} title="Previous (←)">Back</button>
          <button className="play" onClick={toggle} title="Space">{playing ? 'Pause' : 'Play'}</button>
          <button onClick={() => jump(index + 1)} disabled={index >= doc.chunks.length - 1} title="Next (→)">Next</button>
          <button onClick={() => playFrom(index)} title="Repeat (R)">Repeat</button>
        </div>

        <div className="settings">
          <select aria-label="What to do" value={settings.mode} onChange={(e) => change({ mode: e.target.value as Mode })}>
            <option value="both">Read, then explain</option>
            <option value="explain">Only explain</option>
            <option value="read">Only read</option>
          </select>
          <select aria-label="Explain in" value={settings.lang} onChange={(e) => change({ lang: e.target.value as Lang })}>
            <option value="en">English</option>
            <option value="hinglish">Hinglish</option>
            <option value="hi">हिन्दी</option>
            <option value="mr">मराठी</option>
          </select>
          <select aria-label="Voice" value={settings.voice} onChange={(e) => change({ voice: e.target.value as Voice })}>
            <option value="natural-female">Emma, natural</option>
            <option value="natural-male">Brian, natural</option>
            <option value="indian-female">Indian female</option>
            <option value="indian-male">Indian male</option>
          </select>
          <select aria-label="Speed" value={settings.rate} onChange={(e) => change({ rate: Number(e.target.value) })}>
            {[0.8, 1, 1.15, 1.3, 1.5, 1.75, 2].map((r) => <option key={r} value={r}>{r}×</option>)}
          </select>
        </div>
      </aside>
    </div>
  )
}
