import type { Lang, Voice } from './api'

const NATURAL = { female: 'en-US-EmmaMultilingualNeural', male: 'en-US-BrianMultilingualNeural' }
const INDIAN = {
  en: { female: 'en-IN-NeerjaExpressiveNeural', male: 'en-IN-PrabhatNeural' },
  hi: { female: 'hi-IN-SwaraNeural', male: 'hi-IN-MadhurNeural' },
  mr: { female: 'mr-IN-AarohiNeural', male: 'mr-IN-ManoharNeural' },
}

const voiceFamily = (text: string, lang: Lang) =>
  /[ऀ-ॿ]/.test(text) ? (lang === 'mr' ? 'mr' : 'hi') : lang === 'mr' ? 'mr' : lang === 'en' ? 'en' : 'hi'

/** The natural voices speak Hindi well, but turn Hindi in Latin letters into nonsense; the Indian ones do not. */
function pickVoice(text: string, lang: Lang, voice: Voice) {
  const [style, who] = voice.split('-') as ['natural' | 'indian', 'female' | 'male']
  const family = voiceFamily(text, lang)
  const romanHindi = family === 'hi' && !/[ऀ-ॿ]/.test(text)
  return style === 'natural' && family !== 'mr' && !romanHindi ? NATURAL[who] : INDIAN[family][who]
}

/** The document is read in its own language, whatever language the explanation uses. */
export const readingLang = (text: string, lang: Lang): Lang => (lang === 'mr' && /[\u0900-\u097F]/.test(text) ? 'mr' : 'en')

const speakable = (text: string) => text.replace(/[★•|*_`#→<>"“”]/g, ' ').replace(/\s+/g, ' ').trim()

const speechUrl = (text: string, lang: Lang, voice: Voice, path = '/api/speech') =>
  `${path}?${new URLSearchParams({ text: speakable(text), voice: pickVoice(text, lang, voice) })}`

/** Whole sentences, about 10 to 20 seconds each. Making the voice for a long explanation in one go takes up to 20 seconds. */
function pieces(text: string): { text: string; from: number }[] {
  const out: { text: string; from: number }[] = []
  let from = 0
  for (const m of text.matchAll(/[।.?!]["”’]?\s+|\n+/g)) {
    const to = m.index + m[0].length
    if (to - from >= 120) {
      out.push({ text: text.slice(from, to), from })
      from = to
    }
  }
  if (/[\p{L}\p{N}]/u.test(text.slice(from))) out.push({ text: text.slice(from), from })
  return out
}

const load = (text: string, lang: Lang, voice: Voice) => void fetch(speechUrl(text, lang, voice)).catch(() => {})

/** Make the first audio ahead of time so there is no silence between sections. */
export const prepare = (text: string, lang: Lang, voice: Voice) => pieces(text).slice(0, 2).forEach((p) => load(p.text, lang, voice))

export type Range = [start: number, end: number]

/** Find each spoken word in the text on screen, which also holds punctuation the voice skips. */
async function wordRanges(text: string, url: string): Promise<{ at: number; range: Range }[]> {
  const words: [number, string][] = await fetch(url).then((r) => (r.ok ? r.json() : []))
  const lower = text.toLowerCase()
  let from = 0
  return words.flatMap(([at, word]) => {
    const start = lower.indexOf(word.toLowerCase(), from)
    if (start < 0 || start - from > 80) return [] // spoken differently from how it is written
    from = start + word.length
    return [{ at, range: [start, from] as Range }]
  })
}

/** One voice channel. pause() holds it exactly where it is; stop() abandons it. */
export class Speaker {
  private audio = new Audio()
  private finish: (() => void) | null = null
  private paused = false
  private fallback = false
  private frame = 0
  private turn = 0 // goes up whenever speech is abandoned
  rate = 1

  /** onWord gets the place in the text of the word being said. */
  async speak(text: string, lang: Lang, voice: Voice, onWord: (range: Range) => void): Promise<void> {
    this.silence()
    const turn = this.turn
    const parts = pieces(text)
    for (const [i, part] of parts.entries()) {
      parts.slice(i + 1, i + 3).forEach((p) => load(p.text, lang, voice))
      await this.say(part.text, lang, voice, ([a, b]) => onWord([a + part.from, b + part.from]))
      if (this.turn !== turn) return
    }
  }

  private say(text: string, lang: Lang, voice: Voice, onWord: (range: Range) => void): Promise<void> {
    return new Promise((resolve) => {
      this.finish = resolve
      this.audio.onended = () => this.end()
      this.audio.onerror = () => this.speakOffline(speakable(text), voiceFamily(text, lang))
      this.audio.src = speechUrl(text, lang, voice)
      this.audio.playbackRate = this.rate
      this.start()
      this.follow(text, speechUrl(text, lang, voice, '/api/speech/words'), onWord)
    })
  }

  private async follow(text: string, url: string, onWord: (range: Range) => void) {
    const mine = this.finish
    const words = await wordRanges(text, url).catch(() => [])
    let last = -1
    const tick = () => {
      if (this.finish !== mine) return
      const now = words.findLastIndex((w) => w.at <= this.audio.currentTime)
      if (now !== last && now >= 0) onWord(words[(last = now)].range)
      this.frame = requestAnimationFrame(tick)
    }
    if (this.finish !== mine) return
    if (words.length) tick()
    else onWord([0, text.length]) // no timings, for example offline: mark the whole piece
  }

  /** No internet: use the voice built into the browser. */
  private speakOffline(text: string, family: string) {
    if (!this.finish) return
    this.fallback = true
    const u = new SpeechSynthesisUtterance(text)
    u.lang = `${family}-IN`
    u.rate = this.rate
    const finish = this.finish
    u.onend = u.onerror = () => { if (this.finish === finish) this.end() }
    speechSynthesis.speak(u)
    if (this.paused) speechSynthesis.pause()
  }

  private start() {
    if (this.paused) return
    if (this.fallback) speechSynthesis.resume()
    // Load errors arrive through onerror; a rejected play() after pause() is expected.
    else if (this.finish) this.audio.play().catch(() => {})
  }

  private end() {
    cancelAnimationFrame(this.frame)
    const finish = this.finish
    this.finish = null
    this.fallback = false
    finish?.()
  }

  private silence() {
    this.turn++
    this.audio.onended = this.audio.onerror = null
    this.audio.pause()
    if (this.fallback) speechSynthesis.cancel()
    this.end()
  }

  setRate(rate: number) {
    this.rate = this.audio.playbackRate = this.audio.defaultPlaybackRate = rate
  }
  pause() {
    this.paused = true
    if (this.fallback) speechSynthesis.pause()
    else this.audio.pause()
  }
  resume() {
    this.paused = false
    this.start()
  }
  stop() {
    this.silence()
    this.paused = false
  }
}
