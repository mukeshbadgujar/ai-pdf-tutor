import { useEffect, useRef, useState } from 'react'
import type { Heading } from './api'

/** The document's topics. Opens itself at the topic being taught. */
export function Contents({ outline, part, onJump }: { outline: Heading[]; part: number; onJump: (part: number) => void }) {
  const at = outline.findLastIndex((h) => h.part <= part)
  const parent = (i: number) => outline.findLastIndex((h, k) => k < i && h.level < outline[i].level)
  const hasChildren = (i: number) => outline[i + 1]?.level > outline[i].level
  const [open, setOpen] = useState<Set<number>>(new Set())
  const current = useRef<HTMLLIElement>(null)

  useEffect(() => {
    const branch: number[] = []
    for (let i = at; i >= 0; i = parent(i)) branch.push(i)
    setOpen((old) => new Set([...old, ...branch]))
  }, [at])
  useEffect(() => { current.current?.scrollIntoView({ block: 'nearest' }) }, [at, open])

  const visible = (i: number): boolean => {
    const p = parent(i)
    return p < 0 || (open.has(p) && visible(p))
  }
  const toggle = (i: number) => setOpen((old) => {
    const next = new Set(old)
    if (!next.delete(i)) next.add(i)
    return next
  })

  return (
    <nav className="contents" aria-label="Topics">
      <ul>
        {outline.map((h, i) => visible(i) && (
          <li key={i} ref={i === at ? current : undefined} className={i === at ? 'here' : ''} style={{ paddingLeft: h.level * 14 }}>
            {hasChildren(i)
              ? <button className="fold" aria-expanded={open.has(i)} aria-label={`Show topics in ${h.title}`} onClick={() => toggle(i)}>{open.has(i) ? '▾' : '▸'}</button>
              : <span className="fold" />}
            <button className="topic" aria-current={i === at || undefined} title={h.title} onClick={() => onJump(h.part)}>{h.title}</button>
          </li>
        ))}
      </ul>
    </nav>
  )
}
