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
  (await getJson<{ text: string }>(`/api/docs/${id}/explain/${i}?lang=${lang}`)).text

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
