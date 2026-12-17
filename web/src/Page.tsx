import { memo, useRef, type MutableRefObject, type PointerEvent } from 'react'
import type { Chunk, Word } from './api'

export type Picked = { page: number; from: number; to: number; asked?: boolean } // word numbers on that page, in reading order
export type PageActions = {
  seen: (page: number) => void // its picture is loaded, so its words are needed
  click: (part: number, row: number) => void
  pick: (p: Picked | null) => void
  explain: () => void
}
type Box = [x0: number, y0: number, x1: number, y1: number]

/** One box per line of text. */
export function lineBoxes(words: Word[]): Box[] {
  const out: Box[] = []
  for (const [x0, y0, x1, y1] of words) {
    const last = out.at(-1)
    const middle = (y0 + y1) / 2
    if (last && middle > last[1] && middle < last[3] && x0 >= last[0] && x0 - last[2] < 0.03)
      out[out.length - 1] = [last[0], Math.min(last[1], y0), Math.max(last[2], x1), Math.max(last[3], y1)]
    else out.push([x0, y0, x1, y1])
  }
  return out
}

const place = ([x0, y0, x1, y1]: Box) =>
  ({ left: `${x0 * 100}%`, top: `${y0 * 100}%`, width: `${(x1 - x0) * 100}%`, height: `${(y1 - y0) * 100}%` })

type Props = {
  id: string; n: number; size: [number, number]; chunks: Chunk[]; zoom: number
  active: number // the part being taught, or -1 when it is on another page
  finger: Word[] | null // what the voice is at: one word while reading, a sentence while explaining
  soft: boolean // mark the whole part only lightly, because the finger shows the exact place
  words?: Word[]
  picked: Picked | null
  act: MutableRefObject<PageActions>
}

export const Page = memo(function Page({ id, n, size: [w, h], chunks, zoom, active, finger, soft, words, picked, act }: Props) {
  const down = useRef<{ x: number; y: number; word: number } | null>(null)
  const dragged = useRef(false)
  const wait = useRef(0)

  function nearest(e: PointerEvent<HTMLElement>) {
    const box = e.currentTarget.getBoundingClientRect()
    const x = (e.clientX - box.left) / box.width, y = (e.clientY - box.top) / box.height
    let best = -1, least = Infinity
    words?.forEach(([x0, y0, x1, y1], i) => {
      const off = Math.max(x0 - x, x - x1, 0) + 4 * Math.max(y0 - y, y - y1, 0) // the right line first, then the word
      if (off < least) [best, least] = [i, off]
    })
    return best
  }

  const chosen = picked && words ? words.slice(Math.min(picked.from, picked.to), Math.max(picked.from, picked.to) + 1) : []
  const end = chosen.at(-1)
  const boxes = finger ? lineBoxes(finger) : []

  return (
    <div className="page" style={{ aspectRatio: `${w} / ${h}`, width: `${zoom * 100}%`, maxWidth: 900 * zoom }}
      onPointerDown={(e) => {
        if (e.button || e.pointerType === 'touch') return
        dragged.current = false
        if (e.detail < 2) down.current = { x: e.clientX, y: e.clientY, word: nearest(e) }
      }}
      onPointerMove={(e) => {
        const from = down.current
        if (!from || !(e.buttons & 1) || from.word < 0) return
        if (!dragged.current && Math.hypot(e.clientX - from.x, e.clientY - from.y) < 5) return
        if (!dragged.current) e.currentTarget.setPointerCapture(e.pointerId)
        dragged.current = true
        act.current.pick({ page: n, from: from.word, to: nearest(e) })
      }}
      onClickCapture={(e) => {
        if (dragged.current) e.stopPropagation() // the end of a selection, not a click
        dragged.current = false
      }}
      onClick={(e) => {
        clearTimeout(wait.current)
        if (e.detail > 1) return
        act.current.pick(null)
        const hit = (e.target as HTMLElement).dataset
        if (hit.part) wait.current = window.setTimeout(() => act.current.click(Number(hit.part), Number(hit.row)), 220) // unless it becomes a double click
      }}
      onDoubleClick={() => {
        const word = down.current?.word ?? -1
        if (word >= 0) act.current.pick({ page: n, from: word, to: word })
      }}>
      <img src={`/api/docs/${id}/pages/${n}.png?large=${zoom > 1.2}`} loading="lazy" draggable={false} alt={`Page ${n + 1}`} onLoad={() => act.current.seen(n)} />
      {chunks.map((c, i) => c.page === n && c.rects.map((r, k) => (
        <div key={`${i}-${k}`} className={`hit ${i === active ? `active ${soft ? 'soft' : ''}` : ''} ${c.kind}`} data-part={i} data-row={k} style={place(r as Box)} />
      )))}
      {boxes.map((b, k) => ( // a new line gets a new marker, so it glides along a line but never across the page
        <i key={`${b[1]}-${boxes.length > 1 || finger!.length > 1 ? b[0] : k}`} className="finger" style={place(b)} />
      ))}
      {lineBoxes(chosen).map((b, k) => <i key={k} className="picked" style={place(b)} />)}
      {end && !picked!.asked && (
        <button className="explain" style={{ left: `${Math.min(80, Math.max(2, end[0] * 100))}%`, top: `${end[3] * 100}%` }}
          onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); act.current.explain() }}>Explain this</button>
      )}
    </div>
  )
})
