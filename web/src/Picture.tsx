import { useEffect, useMemo, useRef, useState } from 'react'
import dagre from '@dagrejs/dagre'
import { Handle, MarkerType, Position, ReactFlow, type Edge, type Node, type NodeProps, type ReactFlowInstance } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import * as L from 'lucide-react'
import type { Visual } from './api'

const ICONS: Record<string, L.LucideIcon> = {
  user: L.User, users: L.Users, robot: L.Bot, brain: L.Brain, document: L.FileText, search: L.Search, database: L.Database,
  tool: L.Wrench, gear: L.Settings, code: L.Code, question: L.CircleHelp, check: L.Check, cross: L.X, warning: L.TriangleAlert,
  shield: L.Shield, clock: L.Clock, repeat: L.Repeat, split: L.Split, merge: L.Merge, start: L.Play, stop: L.Square,
  message: L.MessageSquare, key: L.Key, lock: L.Lock, star: L.Star, target: L.Target, idea: L.Lightbulb, list: L.List, box: L.Box,
  chart: L.ChartColumn, money: L.Coins, cloud: L.Cloud, link: L.Link, save: L.Save, eye: L.Eye, pencil: L.Pencil,
}
const HUES = [205, 160, 28, 275, 340, 95, 235]
const W = 200, H = 104

type Card = { label: string; note: string; icon?: string; hue: number; at: number; bar?: number; state?: 'later' | 'now' | 'seen' }
type CardNode = Node<Card, 'card'>
type Spot = { id: string; x: number; y: number; w?: number; h?: number; card: Card }

function CardView({ data }: NodeProps<CardNode>) {
  const Icon = data.icon ? ICONS[data.icon] ?? L.Box : null
  return (
    <div className={`card ${data.state} ${Icon ? '' : 'side'}`} style={{ '--hue': data.hue } as React.CSSProperties}>
      {(['Left', 'Right', 'Top', 'Bottom'] as const).flatMap((side) => (['source', 'target'] as const).map((type) =>
        <Handle key={side + type} id={side[0] + type[0]} type={type} position={Position[side]} isConnectable={false} />))}
      {Icon && <i><Icon size={20} strokeWidth={2.2} /></i>}
      <div><b>{data.label}</b>{data.note && <span>{data.note}</span>}
        {data.bar !== undefined && <em style={{ width: `${Math.max(3, data.bar * 100)}%` }} />}</div>
    </div>
  )
}
const nodeTypes = { card: CardView }

/** Boxes and arrows with their places. The model only says what belongs in the picture; this decides where. */
function layout(v: Visual, wide: number): { spots: Spot[]; edges: Edge[] } {
  const groups = [...new Set(v.items.map((i) => i.group))]
  const most = Math.max(...v.items.map((i) => Math.abs(i.value ?? 0)), 1e-9)
  const card = (i: Visual['items'][number], n: number): Card => ({
    label: i.label, note: i.note, icon: i.icon, at: i.at, hue: HUES[(v.kind === 'compare' ? groups.indexOf(i.group) : n) % HUES.length],
    ...(v.kind === 'numbers' ? { bar: Math.abs(i.value ?? 0) / most, note: [i.value?.toLocaleString('en-IN'), i.note].filter(Boolean).join(' · ') } : {}),
  })
  const at = (place: (n: number) => [number, number], w?: number): Spot[] =>
    v.items.map((i, n) => { const [x, y] = place(n); return { id: i.id, x, y, w, card: card(i, n) } })
  const n = v.items.length

  if (v.kind === 'flow') {
    const tries = (['LR', 'TB'] as const).map((rankdir) => {
      const g = new dagre.graphlib.Graph()
      g.setGraph({ rankdir, nodesep: 36, ranksep: rankdir === 'LR' ? 84 : 58 })
      g.setDefaultEdgeLabel(() => ({}))
      v.items.forEach((i) => g.setNode(i.id, { width: W, height: H }))
      v.links.forEach((k) => g.setEdge(k.source, k.target))
      dagre.layout(g)
      const { width = 1, height = 1 } = g.graph()
      return { g, rankdir, size: Math.min(wide / width, 1 / height) }
    })
    const { g, rankdir } = tries[0].size >= tries[1].size ? tries[0] : tries[1]
    const along = rankdir === 'LR' ? 'x' : 'y'
    const [out, into, around] = rankdir === 'LR' ? ['R', 'L', 'B'] : ['B', 'T', 'R']
    return {
      spots: v.items.map((i, k) => ({ id: i.id, x: g.node(i.id).x - W / 2, y: g.node(i.id).y - H / 2, card: card(i, k) })),
      edges: v.links.map((k, i) => {
        const back = g.node(k.target)[along] <= g.node(k.source)[along] // a loop goes around the side
        if (!back) return edge(`${i}`, k.source, k.target, out, into, k.label)
        // Far enough out to pass every box on the way.
        const far = around === 'B' ? (id: string) => g.node(id).y + H / 2 : (id: string) => g.node(id).x + W / 2
        const offset = Math.max(...v.items.map((i) => far(i.id))) - Math.max(far(k.source), far(k.target)) + 28
        return { ...edge(`${i}`, k.source, k.target, around, around, k.label), pathOptions: { offset } } as Edge
      }),
    }
  }
  const cols = [...Array(n)].map((_, c) => c + 1).reduce((best, c) => { // the grid that fills the space best
    const fit = (k: number) => Math.min(wide / (k * (W + 64)), 1 / (Math.ceil(n / k) * (H + 64)))
    return fit(c) > fit(best) * 1.01 ? c : best
  }, 1)
  const next = (from: number, to: number, a: string, b: string) => edge(`${from}`, v.items[from].id, v.items[to].id, a, b)
  if (v.kind === 'cycle') {
    const r = Math.max(150, n * 42)
    const angle = (k: number) => (k / n) * 2 * Math.PI - Math.PI / 2
    const spots = at((k) => [Math.cos(angle(k)) * r * Math.min(1.6, Math.max(1, wide)), Math.sin(angle(k)) * r])
    const side = (a: Spot, b: Spot) => Math.abs(b.x - a.x) > Math.abs(b.y - a.y) ? (b.x > a.x ? ['R', 'L'] : ['L', 'R']) : b.y > a.y ? ['B', 'T'] : ['T', 'B']
    return { spots, edges: spots.map((s, k) => { const to = (k + 1) % n; const [a, b] = side(s, spots[to]); return next(k, to, a, b) }) }
  }
  if (v.kind === 'steps') {
    // every second row walks back
    const spots = at((k) => { const row = Math.floor(k / cols), c = k % cols; return [(row % 2 ? cols - 1 - c : c) * (W + 64), row * (H + 64)] })
    return { spots, edges: spots.slice(1).map((s, k) => s.y !== spots[k].y ? next(k, k + 1, 'B', 'T') : s.x > spots[k].x ? next(k, k + 1, 'R', 'L') : next(k, k + 1, 'L', 'R')) }
  }
  if (v.kind === 'compare') {
    const below = groups.map(() => 0)
    const spots = at((k) => { const g = groups.indexOf(v.items[k].group); return [g * (W + 130), 66 + below[g]++ * (H + 14)] }, W + 60)
    const heads = groups.map((name, g): Spot => ({
      id: `side${g}`, x: g * (W + 130), y: 0, w: W + 60, h: 48,
      card: { label: name, note: '', hue: HUES[g], at: Math.min(...v.items.filter((i) => i.group === name).map((i) => i.at)) },
    }))
    return { spots: [...heads, ...spots], edges: [] }
  }
  if (v.kind === 'numbers') return { spots: at((k) => [0, k * (H + 6)], 440), edges: [] }
  return { spots: at((k) => [(k % cols) * (W + 34), Math.floor(k / cols) * (H + 26)], W + 10), edges: [] }
}

const edge = (id: string, source: string, target: string, a: string, b: string, label = ''): Edge => ({
  id: `e${id}`, source, target, sourceHandle: `${a}s`, targetHandle: `${b}t`, label, type: 'smoothstep',
  markerEnd: { type: MarkerType.ArrowClosed, width: 18, height: 18 },
})

/** heard: how far into the explanation the voice is. Everything named by then is visible, the newest glows. */
export default function Picture({ visual, heard }: { visual: Visual; heard: number }) {
  const frame = useRef<HTMLDivElement>(null)
  const [flow, setFlow] = useState<ReactFlowInstance<CardNode> | null>(null)
  const [size, setSize] = useState('')
  useEffect(() => {
    const watch = new ResizeObserver(([e]) => setSize(`${Math.round(e.contentRect.width)}x${Math.round(e.contentRect.height)}`))
    watch.observe(frame.current!)
    return () => watch.disconnect()
  }, [])
  const [w, h] = size.split('x').map(Number)
  const wide = w && h ? Math.round((w / h) * 2) / 2 : 2
  const { spots, edges } = useMemo(() => layout(visual, wide), [visual, wide])

  const newest = Math.max(-1, ...spots.filter((s) => s.card.at <= heard).map((s) => s.card.at))
  const nodes = useMemo(() => spots.map((s): CardNode => ({
    id: s.id, type: 'card', position: { x: s.x, y: s.y }, width: s.w ?? W, height: s.h ?? H,
    data: { ...s.card, state: s.card.at > newest ? 'later' : s.card.at === newest ? 'now' : 'seen' },
  })), [spots, newest])
  const state = new Map(nodes.map((n) => [n.id, n.data.state]))
  const arrows = edges.map((e) => {
    const there = state.get(e.source) !== 'later' && state.get(e.target) !== 'later'
    const now = there && (state.get(e.target) === 'now' || state.get(e.source) === 'now')
    return { ...e, animated: now, className: there ? (now ? 'now' : 'seen') : 'later' }
  })

  // The camera opens on the first items and widens as more of the picture is told.
  useEffect(() => {
    if (!flow || !size) return
    const told = nodes.filter((n) => n.data.state !== 'later')
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches
    flow.fitView({ nodes: told.length > 1 ? told : nodes, padding: edges.some((e) => e.sourceHandle?.[0] === e.targetHandle?.[0]) ? '60px' : '28px', maxZoom: 1.25, duration: still ? 0 : 700 })
  }, [flow, nodes, size])

  return (
    <figure className="picture" aria-label={visual.title}>
      <figcaption>{visual.title}</figcaption>
      <div ref={frame}>
        <ReactFlow nodes={nodes} edges={arrows} nodeTypes={nodeTypes} onInit={setFlow} minZoom={0.2} fitView
          nodesDraggable={false} nodesConnectable={false} elementsSelectable={false} nodesFocusable={false} edgesFocusable={false}
          />
      </div>
    </figure>
  )
}
