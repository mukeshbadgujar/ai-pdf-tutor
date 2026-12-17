import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Maximize2, Minimize2, RotateCcw, Settings2, SkipBack, SkipForward } from 'lucide-react'
import { ask, draw, explain, getDoc, getWords, point, type Doc, type Lang, type Pointer, type Turn, type Visual, type Voice, type Word } from './api'
import { Contents } from './Contents'
import { LayoutMenu, layoutNames, type Layout } from './Layouts'
import { findPlace, savedPosition } from './Library'
import { Page, type PageActions, type Picked } from './Page'
import { prepare, readingLang, Speaker, type Range } from './speaker'

type Mode = 'both' | 'explain' | 'read'
const Picture = lazy(() => import('./Picture'))

type Phase = 'idle' | 'reading' | 'thinking' | 'explaining'
type Settings = { mode: Mode; lang: Lang; voice: Voice; rate: number; zoom: number; contents: boolean; layout: Layout }

const DEFAULTS: Settings = { mode: 'both', lang: 'en', voice: 'natural-female', rate: 1, zoom: 1, contents: true, layout: 'side' }
function loadSettings(): Settings {
  const s = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('settings') ?? '{}') }
  if (!s.voice.includes('-')) s.voice = `natural-${s.voice}` // saved before the natural voices existed
  if (!layoutNames.includes(s.layout)) s.layout = 'side'
  return s
}
const AWAY = 5 * 60_000 // stop playing when you have been out of this window this long
const clampZoom = (z: number) => Math.min(4, Math.max(0.5, Math.round(z * 100) / 100))

const Recognition = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition

type Spoken = { where: 'text' | 'explanation' | 'answer'; range: Range } | null

/** Text in three shades: already said, being said, still to come. */
function Follow({ text, range }: { text: string; range?: Range }) {
  const word = useRef<HTMLElement>(null)
  const marker = useRef<HTMLElement>(null)
  const frame = useRef(0)
  const goal = useRef(-1) // where the running scroll is heading

  // The yellow marker glides along the line, and starts fresh on a new one.
  useLayoutEffect(() => {
    const w = word.current, m = marker.current
    if (!w || !m) return
    const sameLine = m.dataset.top === String(w.offsetTop)
    m.dataset.top = String(w.offsetTop)
    m.style.transitionDuration = sameLine ? '' : '0s'
    m.style.transform = `translate(${w.offsetLeft}px, ${w.offsetTop}px)`
    m.style.width = `${w.offsetWidth}px`
    m.style.height = `${w.offsetHeight}px`
  }, [range])

  // The text rolls up gently, one line at a time.
  useEffect(() => {
    const stop = () => { cancelAnimationFrame(frame.current); goal.current = -1 }
    const box = word.current?.closest<HTMLElement>('.caption')
    if (!box) return stop()
    const held = () => Date.now() - Number(box.dataset.held ?? 0) < 4000 // you are reading ahead: come back in a moment
    if (held()) return
    const line = parseFloat(getComputedStyle(box).lineHeight)
    const above = Math.max(1, Math.floor(box.clientHeight / line / 3)) // lines kept above the spoken one
    const lineTop = Math.round(word.current!.offsetTop / line) * line
    const top = Math.max(0, Math.min(lineTop - above * line, box.scrollHeight - box.clientHeight))
    if (goal.current === top || Math.abs(box.scrollTop - top) < 1) return
    stop()
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return void (box.scrollTop = top)
    goal.current = top
    const from = box.scrollTop
    const began = performance.now()
    const step = (now: number) => {
      if (held()) return stop()
      const t = Math.min(1, Math.max(0, (now - began) / 800))
      box.scrollTop = from + (top - from) * (t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2)
      if (t < 1) frame.current = requestAnimationFrame(step)
      else goal.current = -1
    }
    frame.current = requestAnimationFrame(step)
  }, [range])
  useEffect(() => () => cancelAnimationFrame(frame.current), [])

  if (!range) return text
  return <><i className="marker" ref={marker} /><span className="said">{text.slice(0, range[0])}</span><mark className="saying" ref={word}>{text.slice(...range)}</mark>{text.slice(range[1])}</>
}

export function Reader({ id, onClose }: { id: string; onClose: () => void }) {
  const [doc, setDoc] = useState<Doc | null>(null)
  const [index, setIndex] = useState(() => savedPosition(id))
  const [playing, setPlaying] = useState(false)
  const [away, setAway] = useState(false) // paused because you left
  const [phase, setPhase] = useState<Phase>('idle')
  const [explanation, setExplanation] = useState('')
  const [visual, setVisual] = useState<Visual | 'none' | null>(null) // null while it is being drawn
  const [pointers, setPointers] = useState<Pointer[] | null>(null) // which sentence on the page each spoken one is about
  const [words, setWords] = useState<Record<number, Word[]>>({}) // by page
  const [picked, setPicked] = useState<Picked | null>(null) // selected on the page
  const [heard, setHeard] = useState(-1) // how far into the explanation the voice is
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
  const drawn = useRef(new Map<string, Promise<Visual>>()).current
  const pointed = useRef(new Map<string, Promise<Pointer[]>>()).current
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

  // Opening Topics, another layout or a smaller window changes the page size: stay on the part being taught.
  useEffect(() => {
    if (!pages.current) return
    const watch = new ResizeObserver(() => document.querySelector('.hit.active')?.scrollIntoView({ block: 'center' }))
    watch.observe(pages.current)
    return () => watch.disconnect()
  }, [doc])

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
  useEffect(() => { log.current?.scrollTo({ top: 0 }) }, [index, explanation])

  const getExplanation = useCallback((i: number, lang: Lang) => {
    const key = `${i}:${lang}`
    if (!explained.has(key)) {
      const p = explain(id, i, lang).then(({ text, keep }) => {
        if (!keep) explained.delete(key)
        return text
      })
      p.catch(() => explained.delete(key)) // allow a retry
      explained.set(key, p)
    }
    return explained.get(key)!
  }, [id])

  const getVisual = useCallback((i: number, lang: Lang, text: string) => {
    const key = `${i}:${lang}:${text}`
    if (!drawn.has(key)) {
      const p = draw(id, i, lang, text)
      p.catch(() => drawn.delete(key))
      drawn.set(key, p)
    }
    return drawn.get(key)!
  }, [id])

  const getPointers = useCallback((i: number, lang: Lang, text: string) => {
    const key = `${i}:${lang}:${text}`
    if (!pointed.has(key)) {
      const p = point(id, i, lang, text)
      p.catch(() => pointed.delete(key))
      pointed.set(key, p)
    }
    return pointed.get(key)!
  }, [id])
  useEffect(() => {
    setPointers(null)
    if (!explanation || settings.layout === 'picture') return
    let here = true
    getPointers(index, settings.lang, explanation).then((p) => here && setPointers(p), () => {}) // without it the whole part stays marked
    return () => { here = false }
  }, [explanation, settings.layout === 'picture'])

  // Draw what is on screen, also when the picture is switched on halfway.
  useEffect(() => {
    setVisual(null)
    if (!explanation || settings.layout === 'page') return
    let here = true
    getVisual(index, settings.lang, explanation).then((v) => here && setVisual(v), () => here && setVisual('none'))
    return () => { here = false }
  }, [explanation, settings.layout === 'page'])

  // Diagrams are never read out, and a table only when nothing will explain it.
  const willRead = ({ chunks }: Doc, i: number, mode: Mode) =>
    chunks[i].kind === 'heading' || (chunks[i].kind === 'text' && mode !== 'explain') || (chunks[i].kind === 'table' && mode === 'read')
  const willExplain = (d: Doc, i: number, mode: Mode) => mode !== 'read' && d.chunks[i].kind !== 'heading'

  // One after the other, because each explanation carries on from the one before.
  async function prefetch(d: Doc, from: number) {
    const { mode, lang, voice } = latest.current
    for (let i = from; i < Math.min(from + 2, d.chunks.length); i++) {
      if (willRead(d, i, mode)) prepare(d.chunks[i].text, readingLang(d.chunks[i].text, lang), voice)
      if (willExplain(d, i, mode)) await getExplanation(i, lang).then((t) => {
        prepare(t, lang, voice)
        if (latest.current.layout !== 'page') getVisual(i, lang, t).catch(() => {})
        if (latest.current.layout !== 'picture') getPointers(i, lang, t).catch(() => {})
      }, () => {})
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
        setHeard(-1)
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
          await reader.speak(text, lang, voice, (range) => { setSpoken({ where: 'explanation', range }); setHeard(range[1]) })
          setSpoken(null)
          if (current()) setHeard(Infinity)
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
    setHeard(-1)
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

  async function submit(text: string, special?: { label: string; ask: string; part?: number; learn?: boolean }) {
    const question = special?.label ?? text.trim()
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
      const full = await ask(id, { chunk: special?.part ?? index, question: special?.ask ?? question, lang, learn: special?.learn ?? !special }, control.signal, (t) => { show(t); say(t, false) })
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
      if (!special) setDraft(question)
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

  const hold = (e: React.SyntheticEvent<HTMLElement>) => { e.currentTarget.dataset.held = String(Date.now()) }
  const before = useRef<Layout>('side') // where the V key and the picture's corner button go back to
  const setLayout = (layout: Layout) => {
    if (settings.layout !== 'page' && settings.layout !== 'picture') before.current = settings.layout
    setSettings((s) => ({ ...s, layout }))
  }
  const toggleOnly = (only: 'page' | 'picture') => setLayout(settings.layout === only ? before.current : only)
  const toggleContents = () => setSettings((s) => ({ ...s, contents: !s.contents }))

  const keys = useRef<(e: KeyboardEvent) => void>(() => {})
  keys.current = (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || (e.target as HTMLElement).closest('input, select')) return
    if (e.key === 'Escape' && picked) return setPicked(null)
    const action = {
      ' ': toggle, ArrowRight: () => jump(index + 1), ArrowLeft: () => jump(index - 1),
      r: () => playFrom(index), '+': () => setZoom((z) => z * 1.2), '=': () => setZoom((z) => z * 1.2),
      '-': () => setZoom((z) => z / 1.2), '0': () => setZoom(() => 1), q: () => input.current?.focus(), m: listen, t: toggleContents, v: () => toggleOnly('page'),
    }[e.key] ?? (layoutNames[Number(e.key) - 1] && (() => setLayout(layoutNames[Number(e.key) - 1])))
    if (!action) return
    e.preventDefault()
    action()
  }
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e)
    addEventListener('keydown', on)
    return () => removeEventListener('keydown', on)
  }, [])

  const left = useRef(() => {})
  left.current = () => {
    if (!playing && !answering) return
    hush()
    if (playing) pause()
    setAway(true)
  }
  useEffect(() => { if (playing || answering) setAway(false) }, [playing, answering])
  useEffect(() => {
    let timer = 0
    const check = () => {
      clearTimeout(timer)
      if (document.hidden || !document.hasFocus()) timer = window.setTimeout(() => left.current(), AWAY)
    }
    check()
    addEventListener('blur', check)
    addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      clearTimeout(timer)
      removeEventListener('blur', check)
      removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [])

  const act = useRef<PageActions>(null!)
  act.current = {
    seen: (n) => { if (!words[n]) getWords(id, n).then((w) => setWords((all) => ({ ...all, [n]: w })), () => {}) },
    click: (part, row) => (part === index && doc?.chunks[part].kind === 'table' ? askRow(doc.chunks[part].text.split('\n')[row]) : jump(part)),
    pick: setPicked,
    explain: () => {
      if (!picked) return
      const chosen = words[picked.page].slice(Math.min(picked.from, picked.to), Math.max(picked.from, picked.to) + 1)
      const text = chosen.map((w) => w[4]).join(' ')
      setPicked({ ...picked, asked: true })
      submit('', {
        label: `Explain: “${text.length > 90 ? `${text.slice(0, 90)}…` : text}”`,
        ask: `Explain this bit of the page, in easy words, and what it means here: "${text}"`,
        part: chosen.find((w) => w[5] >= 0)?.[5], learn: true,
      })
    },
  }
  useEffect(() => { if (!answering) setPicked((p) => (p?.asked ? null : p)) }, [answering])

  // Where the voice is on the page: the word being read, or the sentence being explained.
  const here = words[doc?.chunks[index].page ?? -1]
  const pointer = explanation && pointers ? pointers.findLast((p) => p.at <= Math.max(heard, 0)) : undefined
  const range = spoken?.where === 'text' ? spoken.range : heard >= 0 ? pointer?.range : undefined
  const [from, to] = range ?? [-1, -1]
  const finger = useMemo(() => {
    const found = to > 0 && here?.filter((w) => w[5] === index && w[6] >= 0 && w[6] < to && w[7] > from)
    return found && found.length ? found : null
  }, [here, index, from, to])
  const soft = !!finger || (!!explanation && !!pointers?.some((p) => p.range) && !!here)

  // Zoomed in, or in a long part: bring the line into view, unless you are looking elsewhere.
  const line = finger?.[0][1]
  useEffect(() => {
    const el = pages.current, mark = el?.querySelector('.finger')
    if (!el || !mark || Date.now() - Number(el.dataset.held ?? 0) < 4000) return
    const a = el.getBoundingClientRect(), b = mark.getBoundingClientRect()
    if (b.top < a.top + 30 || b.bottom > a.bottom - 30 || b.left < a.left || b.right > a.right) mark.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' })
  }, [line, index])

  if (!doc) return <main className="library"><p>{error || 'Opening…'}</p><button onClick={onClose}>Back to my notes</button></main>

  const layout = settings.mode === 'read' ? 'page' : settings.layout // nothing is drawn when nothing is explained
  const showContents = settings.contents && doc.outline.length > 0
  const chunk = doc.chunks[index]
  const shown = turns.filter((t) => t.part === index) // answers stay with the part they were asked on
  const status = listening ? 'Listening to you…'
    : answering ? 'Answering you'
    : away ? 'Paused while you were away. Press Play to go on.'
    : !playing ? (active.current ? 'Paused' : 'Ready')
    : { idle: 'Ready', reading: 'Reading', thinking: 'Thinking…', explaining: 'Explaining' }[phase]

  return (
    <div className="reader" data-layout={layout}>
      <header className="toolbar">
        <button className="quiet" onClick={onClose}>← My notes</button>
        <strong title={doc.title}>{doc.title}</strong>
        {doc.outline.length > 0 && (
          <button aria-pressed={showContents} title="Show or hide the topics (T)" onClick={toggleContents}>Topics</button>
        )}
        <button popoverTarget="layouts" title="Choose a layout (1 to 7)">Layout</button>
        <LayoutMenu value={settings.layout} onPick={setLayout}
          note={settings.mode === 'read' ? '“Only read” has no pictures, so only the page is shown.' : undefined} />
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
      </header>

      <main>
        {showContents && <Contents outline={doc.outline} part={index} onJump={jump} />}
        <section className="pages" aria-label="Document" ref={pages} onWheel={hold}>
          {doc.pages.map((size, n) => {
            const on = n === chunk.page
            return <Page key={n} {...{ id, n, size, zoom, act }} chunks={doc.chunks} words={words[n]} active={on ? index : -1}
              finger={on ? finger : null} soft={on && soft} picked={picked?.page === n ? picked : null} />
          })}
        </section>
        {layout !== 'page' && (
          <section className="stage" aria-label="Picture of the explanation">
            {visual && visual !== 'none'
              ? <Suspense><Picture visual={visual} heard={heard} /></Suspense>
              : <p className="hint">{visual === 'none' ? 'No picture for this part.'
                : explanation || phase === 'thinking' ? 'Drawing…' : 'The picture appears with the explanation.'}</p>}
            <button aria-label={layout === 'picture' ? 'Smaller picture' : 'Larger picture'} title={layout === 'picture' ? 'Smaller' : 'Larger'} onClick={() => toggleOnly('picture')}>
              {layout === 'picture' ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</button>
          </section>
        )}
      </main>

      <footer>
        <div className="words">
          <p className={`status ${playing || answering || listening ? 'live' : ''}`}>
            <b role="status">{status}</b>
            <span>{chunk.path.slice(-2).join(' › ')}</span>
            {chunk.kind === 'table' && <span>Click a row on the page to hear only that row.</span>}
          </p>
          <div className="caption" ref={log} tabIndex={0} aria-label="What is being said" onWheel={hold} onPointerDown={hold} onTouchMove={hold}>
            {explanation
              ? <p><Follow text={explanation} range={spoken?.where === 'explanation' ? spoken.range : undefined} /></p>
              : chunk.kind === 'diagram' || chunk.kind === 'code'
                ? <p className="hint">{chunk.kind === 'code' ? 'Code' : 'Diagram'}, marked on the page.</p>
                : layout !== 'picture' && here?.some((w) => w[5] === index && w[6] >= 0) // the page shows it better
                  ? <p className="hint">{phase === 'reading' ? 'Reading from the page. Follow the yellow marker.'
                    : phase === 'thinking' ? 'Getting the explanation ready…'
                    : 'Press Play, or click a part of the page. Select any words to have them explained.'}</p>
                : <p className="source"><Follow text={chunk.text} range={spoken?.where === 'text' ? spoken.range : undefined} /></p>}
            {shown.map((t, i) => (
              <div className="turn" key={i}>
                <p className="question">{t.question}</p>
                <p className="answer">
                  {t.answer ? <Follow text={t.answer} range={spoken?.where === 'answer' && i === shown.length - 1 ? spoken.range : undefined} /> : 'Thinking…'}
                </p>
              </div>
            ))}
          </div>
        </div>

        <div className="panel">
          <div className="controls">
            <button onClick={() => jump(index - 1)} disabled={!index} aria-label="Back" title="Previous (←)"><SkipBack size={18} /></button>
            <button className="play" onClick={toggle} title="Space">{playing ? 'Pause' : 'Play'}</button>
            <button onClick={() => jump(index + 1)} disabled={index >= doc.chunks.length - 1} aria-label="Next" title="Next (→)"><SkipForward size={18} /></button>
            <button onClick={() => playFrom(index)} aria-label="Repeat" title="Repeat (R)"><RotateCcw size={18} /></button>
            <button popoverTarget="settings" aria-label="Voice and language" title="Voice and language"><Settings2 size={18} /></button>
          </div>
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
          {error && <p className="error" role="alert">{error}</p>}
          <div id="settings" popover="auto" className="popup settings">
            <label>What to do<select aria-label="What to do" value={settings.mode} onChange={(e) => change({ mode: e.target.value as Mode })}>
              <option value="both">Read, then explain</option>
              <option value="explain">Only explain</option>
              <option value="read">Only read</option>
            </select></label>
            <label>Language<select aria-label="Explain in" value={settings.lang} onChange={(e) => change({ lang: e.target.value as Lang })}>
              <option value="en">English</option>
              <option value="hinglish">Hinglish</option>
              <option value="hi">हिन्दी</option>
              <option value="mr">मराठी</option>
            </select></label>
            <label>Voice<select aria-label="Voice" value={settings.voice} onChange={(e) => change({ voice: e.target.value as Voice })}>
              <option value="natural-female">Emma, natural</option>
              <option value="natural-male">Brian, natural</option>
              <option value="indian-female">Indian female</option>
              <option value="indian-male">Indian male</option>
            </select></label>
            <label>Speed<select aria-label="Speed" value={settings.rate} onChange={(e) => change({ rate: Number(e.target.value) })}>
              {[0.8, 1, 1.15, 1.3, 1.5, 1.75, 2].map((r) => <option key={r} value={r}>{r}×</option>)}
            </select></label>
          </div>
        </div>
      </footer>
    </div>
  )
}
