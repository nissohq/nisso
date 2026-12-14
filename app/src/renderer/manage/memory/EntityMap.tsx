import { useEffect, useMemo, useRef, useState } from 'react'
import type { MemGraph as HsGraph } from '../../../shared/memory-view'
import { useT } from '../../i18n/I18nProvider'

/** Positions in a unit box [-1,1]² from a small force simulation (repulsion, weighted springs, gravity). */
export function layoutGraph(graph: HsGraph, iterations = 420): Map<string, { x: number; y: number }> {
  const n = graph.nodes.length
  const idx = new Map(graph.nodes.map((v, i) => [v.id, i]))
  const xs = new Float64Array(n), ys = new Float64Array(n), vx = new Float64Array(n), vy = new Float64Array(n)
  // Deterministic start on a golden-angle spiral, biggest entities in the middle.
  const order = graph.nodes.map((v, i) => [v.mentions, i] as const).sort((a, b) => b[0] - a[0])
  order.forEach(([, i], k) => {
    const r = Math.sqrt((k + 0.5) / n)
    const a = k * 2.399963
    xs[i] = Math.cos(a) * r
    ys[i] = Math.sin(a) * r
  })
  const maxW = Math.max(1, ...graph.edges.map((e) => e.weight))
  const edges = graph.edges.map((e) => [idx.get(e.source)!, idx.get(e.target)!, e.weight / maxW] as const).filter(([a, b]) => a !== undefined && b !== undefined)
  const k = 0.9 / Math.sqrt(Math.max(1, n))
  for (let it = 0; it < iterations; it++) {
    const cool = 1 - it / iterations
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const dx = xs[i] - xs[j], dy = ys[i] - ys[j]
        const d2 = dx * dx + dy * dy + 1e-4
        const f = (k * k) / d2
        vx[i] += dx * f; vy[i] += dy * f
        vx[j] -= dx * f; vy[j] -= dy * f
      }
    }
    for (const [a, b, w] of edges) {
      const dx = xs[b] - xs[a], dy = ys[b] - ys[a]
      const d = Math.sqrt(dx * dx + dy * dy) + 1e-6
      const f = ((d - k * 1.6) / d) * (0.04 + 0.12 * w)
      vx[a] += dx * f; vy[a] += dy * f
      vx[b] -= dx * f; vy[b] -= dy * f
    }
    for (let i = 0; i < n; i++) {
      vx[i] -= xs[i] * 0.02; vy[i] -= ys[i] * 0.02
      const step = 0.08 * cool
      const s = Math.hypot(vx[i], vy[i])
      const m = s > step ? step / s : 1
      xs[i] += vx[i] * m; ys[i] += vy[i] * m
      vx[i] *= 0.5; vy[i] *= 0.5
    }
  }
  // Fit into [-1,1]².
  let mx = 0
  for (let i = 0; i < n; i++) mx = Math.max(mx, Math.abs(xs[i]), Math.abs(ys[i]))
  const out = new Map<string, { x: number; y: number }>()
  graph.nodes.forEach((v, i) => out.set(v.id, { x: xs[i] / (mx || 1), y: ys[i] / (mx || 1) }))
  return out
}

interface Circle { id: string; x: number; y: number; r: number }
export interface LabelSpot extends Circle { w: number; h: number; always?: boolean }
const LABEL_GAP = 3

/** Where each name goes (its top edge, centred on the circle): under the circle or above it, off the other circles
 * if it can be, and never on another name: then it is left out. Earlier ones win; `always` ones are shown in any case. */
export function placeLabels(labels: LabelSpot[], circles: Circle[]): Map<string, number> {
  const out = new Map<string, number>()
  const taken: { l: number; r: number; t: number; b: number }[] = []
  for (const s of labels) {
    const box = (t: number) => ({ l: s.x - s.w / 2, r: s.x + s.w / 2, t, b: t + s.h })
    const offNames = (t: number) => {
      const b = box(t)
      return !taken.some((o) => b.l < o.r && b.r > o.l && b.t < o.b && b.b > o.t)
    }
    const offCircles = (t: number) => {
      const b = box(t)
      return !circles.some((c) => c.id !== s.id && Math.hypot(c.x - Math.max(b.l, Math.min(c.x, b.r)), c.y - Math.max(b.t, Math.min(c.y, b.b))) < c.r)
    }
    const under = s.y + s.r + LABEL_GAP
    const spots = [under, s.y - s.r - LABEL_GAP - s.h].filter(offNames)
    const top = spots.find(offCircles) ?? spots[0] ?? (s.always ? under : null)
    if (top === null) continue
    out.set(s.id, top)
    taken.push(box(top))
  }
  return out
}

interface Props {
  graph: HsGraph
  selected: string | null
  onSelect: (id: string | null) => void
}

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888'

/** Entity co-occurrence map: size = mentions, line = how often two entities appear together. Drag to pan, wheel to zoom. */
export function EntityMap({ graph, selected, onSelect }: Props) {
  const { t } = useT()
  const wrap = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [size, setSize] = useState({ w: 800, h: 520 })
  const [hover, setHover] = useState<string | null>(null)
  const view = useRef({ x: 0, y: 0, k: 1 })
  const [tick, setTick] = useState(0)
  const pos = useMemo(() => layoutGraph(graph), [graph])
  const maxM = useMemo(() => Math.max(1, ...graph.nodes.map((n) => n.mentions)), [graph])
  const radius = (m: number) => 4 + Math.sqrt(m / maxM) * 20
  const neighbors = useMemo(() => {
    const map = new Map<string, Set<string>>()
    for (const e of graph.edges) {
      if (!map.has(e.source)) map.set(e.source, new Set())
      if (!map.has(e.target)) map.set(e.target, new Set())
      map.get(e.source)!.add(e.target)
      map.get(e.target)!.add(e.source)
    }
    return map
  }, [graph])
  const topLabels = useMemo(() => new Set([...graph.nodes].sort((a, b) => b.mentions - a.mentions).slice(0, 22).map((n) => n.id)), [graph])

  useEffect(() => {
    view.current = { x: 0, y: 0, k: 1 }
    setTick((t) => t + 1)
  }, [graph])

  useEffect(() => {
    const el = wrap.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth || 800, h: el.clientHeight || 520 }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const toScreen = (p: { x: number; y: number }) => {
    const s = Math.min(size.w, size.h) * 0.44 * view.current.k
    return { x: size.w / 2 + view.current.x + p.x * s * (size.w > size.h ? Math.min(1.5, size.w / size.h) : 1), y: size.h / 2 + view.current.y + p.y * s }
  }

  useEffect(() => {
    const c = canvas.current
    const ctx = c?.getContext('2d')
    if (!c || !ctx) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    c.width = size.w * dpr
    c.height = size.h * dpr
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, size.w, size.h)
    const text = css('--text'), muted = css('--muted-text'), line = css('--line'), card = css('--card'), accent = css('--ok')
    const focus = selected ?? hover
    const near = focus ? neighbors.get(focus) ?? new Set<string>() : null
    const maxW = Math.max(1, ...graph.edges.map((e) => e.weight))
    for (const e of graph.edges) {
      const a = pos.get(e.source), b = pos.get(e.target)
      if (!a || !b) continue
      const on = focus && (e.source === focus || e.target === focus)
      const A = toScreen(a), B = toScreen(b)
      ctx.globalAlpha = focus ? (on ? 0.9 : 0.06) : 0.18 + 0.5 * (e.weight / maxW)
      ctx.strokeStyle = on ? accent : muted
      ctx.lineWidth = 0.6 + 2.2 * (e.weight / maxW)
      ctx.beginPath(); ctx.moveTo(A.x, A.y); ctx.lineTo(B.x, B.y); ctx.stroke()
    }
    ctx.globalAlpha = 1
    const ordered = [...graph.nodes].sort((a, b) => a.mentions - b.mentions)
    const labels: (LabelSpot & { label: string; font: string })[] = []
    const circles: Circle[] = []
    for (const n of ordered) {
      const p = pos.get(n.id)
      if (!p) continue
      const s = toScreen(p)
      const r = radius(n.mentions) * Math.sqrt(view.current.k)
      const dim = focus && n.id !== focus && !near?.has(n.id)
      ctx.globalAlpha = dim ? 0.25 : 1
      ctx.fillStyle = n.id === focus ? accent : card
      ctx.strokeStyle = n.id === focus || near?.has(n.id) ? accent : muted
      ctx.lineWidth = n.id === focus ? 2 : 1.2
      ctx.beginPath(); ctx.arc(s.x, s.y, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke()
      const showLabel = n.id === focus || near?.has(n.id) || (!focus && topLabels.has(n.id)) || view.current.k > 1.6
      circles.push({ id: n.id, x: s.x, y: s.y, r })
      if (showLabel && !dim) {
        const px = n.mentions / maxM > 0.4 ? 12 : 11
        const font = `${n.id === focus ? 600 : 500} ${px}px "Geist Variable", system-ui, sans-serif`
        ctx.font = font
        labels.push({ id: n.id, x: s.x, y: s.y, r, w: ctx.measureText(n.label).width, h: px + 2, always: n.id === focus, label: n.label, font })
      }
    }
    // Names go over every circle: the picked one first, then the biggest.
    labels.reverse().sort((a, b) => Number(b.always) - Number(a.always))
    const tops = placeLabels(labels, circles)
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'
    ctx.lineWidth = 3
    ctx.strokeStyle = card
    ctx.globalAlpha = 1
    for (const l of labels) {
      const top = tops.get(l.id)
      if (top === undefined) continue
      ctx.font = l.font
      ctx.strokeText(l.label, l.x, top)
      ctx.fillStyle = l.id === focus ? text : muted
      ctx.fillText(l.label, l.x, top)
    }
    ctx.globalAlpha = 1
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, pos, size, hover, selected, tick, neighbors, topLabels, maxM])

  const hitAt = (cx: number, cy: number): string | null => {
    let best: string | null = null, bestD = Infinity
    for (const n of graph.nodes) {
      const p = pos.get(n.id)
      if (!p) continue
      const s = toScreen(p)
      const d = Math.hypot(cx - s.x, cy - s.y)
      if (d <= radius(n.mentions) * Math.sqrt(view.current.k) + 4 && d < bestD) (best = n.id), (bestD = d)
    }
    return best
  }
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null)
  const local = (e: React.MouseEvent) => {
    const r = canvas.current!.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }

  return (
    <div className="hs-map" ref={wrap}>
      <canvas
        ref={canvas}
        style={{ width: size.w, height: size.h, cursor: hover ? 'pointer' : drag.current ? 'grabbing' : 'grab' }}
        aria-label={t('manage.hindsight.entityMap')}
        role="img"
        onMouseDown={(e) => (drag.current = { ...local(e), moved: false })}
        onMouseMove={(e) => {
          const p = local(e)
          if (drag.current) {
            const dx = p.x - drag.current.x, dy = p.y - drag.current.y
            if (Math.abs(dx) + Math.abs(dy) > 2) drag.current.moved = true
            view.current.x += dx; view.current.y += dy
            drag.current.x = p.x; drag.current.y = p.y
            setTick((t) => t + 1)
          } else setHover(hitAt(p.x, p.y))
        }}
        onMouseUp={(e) => {
          const d = drag.current
          drag.current = null
          if (d && !d.moved) {
            const p = local(e)
            onSelect(hitAt(p.x, p.y))
          }
        }}
        onMouseLeave={() => ((drag.current = null), setHover(null))}
        onWheel={(e) => {
          const k = Math.min(4, Math.max(0.5, view.current.k * (e.deltaY < 0 ? 1.12 : 1 / 1.12)))
          view.current.k = k
          setTick((t) => t + 1)
        }}
      />
      <div className="hs-map-legend">{t('manage.hindsight.mapLegend')}</div>
    </div>
  )
}
