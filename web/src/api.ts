export type Lang = 'en' | 'hinglish' | 'hi' | 'mr'
export type Voice = 'natural-female' | 'natural-male' | 'indian-female' | 'indian-male'
export type Chunk = { page: number; kind: 'heading' | 'text' | 'code' | 'table' | 'diagram'; text: string; path: string[]; rects: number[][] }
export type Heading = { level: number; title: string; part: number }
export type Doc = { id: string; title: string; pages: [number, number][]; chunks: Chunk[]; outline: Heading[] }
export type DocSummary = { id: string; title: string; pages: number; chunks: number }
export type Turn = { question: string; answer: string }

async function check(r: Response) {
  if (r.ok) return r
  const body = await r.json().catch(() => null)
  throw new Error(typeof body?.detail === 'string' ? body.detail : `Request failed (${r.status})`)
}
const getJson = async <T,>(url: string): Promise<T> => (await check(await fetch(url))).json()

export const listDocs = () => getJson<DocSummary[]>('/api/docs')
export const getDoc = (id: string) => getJson<Doc>(`/api/docs/${id}`)
export const explain = async (id: string, i: number, lang: Lang) =>
  getJson<{ text: string; keep: boolean }>(`/api/docs/${id}/explain/${i}?lang=${lang}`)

export type Visual = {
  kind: 'flow' | 'steps' | 'cycle' | 'compare' | 'parts' | 'numbers'
  title: string
  items: { id: string; label: string; note: string; icon: string; group: string; value: number | null; at: number }[]
  links: { source: string; target: string; label: string }[]
}
const about = (what: 'visual' | 'point') => async (id: string, i: number, lang: Lang, text: string) =>
  (await check(await fetch(`/api/docs/${id}/${what}/${i}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lang, text }),
  }))).json()
export const draw: (...of: Parameters<ReturnType<typeof about>>) => Promise<Visual> = about('visual')

/** From place `at` in the explanation, the voice talks about this range of the part's own text. */
export type Pointer = { at: number; range: [number, number] | null }
export const point: (...of: Parameters<ReturnType<typeof about>>) => Promise<Pointer[]> = about('point')

/** A word on the page, and where it stands in the text of its part (-1 if unknown). */
export type Word = [x0: number, y0: number, x1: number, y1: number, word: string, part: number, start: number, end: number]
export const getWords = (id: string, page: number) => getJson<Word[]>(`/api/docs/${id}/pages/${page}/words`)

export async function addDoc(file: File): Promise<string> {
  const body = new FormData()
  body.append('file', file)
  return (await (await check(await fetch('/api/docs', { method: 'POST', body }))).json()).id
}
export const deleteDoc = async (id: string) => void (await check(await fetch(`/api/docs/${id}`, { method: 'DELETE' })))

export const listMemory = () => getJson<string[]>('/api/memory')
export const forget = async (note: string) =>
  void (await check(await fetch(`/api/memory?${new URLSearchParams({ note })}`, { method: 'DELETE' })))

export async function ask(
  id: string, body: { chunk: number; question: string; lang: Lang; learn: boolean },
  signal: AbortSignal, onText: (full: string) => void,
) {
  const r = await check(await fetch(`/api/docs/${id}/ask`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  }))
  const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader()
  let full = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return full
    full += value
    onText(full)
  }
}
