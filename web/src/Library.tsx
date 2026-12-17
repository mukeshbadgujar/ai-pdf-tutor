import { useEffect, useRef, useState } from 'react'
import { addDoc, deleteDoc, forget, listDocs, listMemory, type Chunk, type DocSummary } from './api'

export const savedPosition = (id: string) => Number(localStorage.getItem(`position:${id}`) ?? 0)

/** Parts get new numbers when the app reads documents in a better way, so the place is also kept by its text. */
export function findPlace(id: string, chunks: Chunk[]) {
  const at = Math.min(savedPosition(id), chunks.length - 1)
  const words = localStorage.getItem(`place:${id}`)
  if (!words || chunks[at].text.startsWith(words)) return at
  const found = chunks.findIndex((c) => c.text.includes(words))
  return found < 0 ? at : found
}

export function Library({ onOpen }: { onOpen: (id: string) => void }) {
  const [docs, setDocs] = useState<DocSummary[] | null>(null)
  const [memory, setMemory] = useState<string[]>([])
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [over, setOver] = useState(false)
  const input = useRef<HTMLInputElement>(null)

  const refresh = () => listDocs().then(setDocs).catch((e) => setError(e.message))
  const refreshMemory = () => listMemory().then(setMemory).catch((e) => setError(e.message))
  useEffect(() => { refresh(); refreshMemory() }, [])

  async function add(files: File[]) {
    if (!files.length) return
    setError('')
    const ids: string[] = []
    for (const file of files) {
      setBusy(`Opening ${file.name}…`)
      try { ids.push(await addDoc(file)) } catch (e) { setError(`${file.name}: ${(e as Error).message}`) }
    }
    setBusy('')
    if (files.length === 1 && ids.length === 1) onOpen(ids[0])
    else refresh()
  }

  async function remove(d: DocSummary) {
    if (!confirm(`Remove "${d.title}" from the tutor? Your original file is not touched.`)) return
    await deleteDoc(d.id).catch((e) => setError(e.message))
    localStorage.removeItem(`position:${d.id}`)
    localStorage.removeItem(`place:${d.id}`)
    refresh()
  }

  return (
    <main className="library"
      onDragOver={(e) => { e.preventDefault(); setOver(true) }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); add([...e.dataTransfer.files]) }}>
      <h1>What are we <mark>studying</mark> today?</h1>
      <button className={`drop ${over ? 'over' : ''}`} disabled={!!busy} onClick={() => input.current?.click()}>
        <strong>{busy || 'Drop your notes here, or click to choose'}</strong>
        <span>PDF, Word, PowerPoint, EPUB, text or a photo of a page</span>
      </button>
      <input ref={input} type="file" multiple hidden accept=".pdf,.docx,.pptx,.epub,.txt,.md,.png,.jpg,.jpeg"
        onChange={(e) => { add([...(e.target.files ?? [])]); e.target.value = '' }} />
      {error && <p className="error" role="alert">{error}</p>}
      <ul>
        {docs?.map((d) => {
          const at = savedPosition(d.id)
          const percent = Math.round((at / Math.max(1, d.chunks - 1)) * 100)
          return (
            <li key={d.id}>
              <button className="doc" onClick={() => onOpen(d.id)}>
                <strong>{d.title}</strong>
                <span>{d.pages} pages · {at ? `${percent}% done, continue` : 'not started'}</span>
                <i style={{ width: `${percent}%` }} />
              </button>
              <button className="quiet" aria-label={`Remove ${d.title}`} onClick={() => remove(d)}>Remove</button>
            </li>
          )
        })}
      </ul>
      {memory.length > 0 && (
        <section className="memory">
          <h2>What I remember about how you learn</h2>
          <ul>
            {memory.map((note) => (
              <li key={note}>
                <span>{note}</span>
                <button className="quiet" aria-label={`Forget: ${note}`}
                  onClick={() => forget(note).then(refreshMemory, (e) => setError(e.message))}>Forget</button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <footer className="credit"><a href="https://github.com/mukeshbadgujar/ai-pdf-tutor">AI PDF Tutor by Mukesh Badgujar</a> · free software, AGPL-3.0</footer>
    </main>
  )
}
