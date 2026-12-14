import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useBackground, type BackgroundId } from '../lib/background'
import { PATTERNS } from './patterns'
import './background-pattern.css'

const Drawing = memo(function Drawing({ id, w, h, strength = 1 }: { id: Exclude<BackgroundId, 'plain'>; w: number; h: number; strength?: number }) {
  const { opacity, draw } = PATTERNS[id]
  const shapes = useMemo(() => draw(w, h), [draw, w, h])
  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={{ opacity: opacity * strength }} aria-hidden="true">
      {shapes.map((s, i) => (
        <path key={i} d={s.d} className={s.fill ? 'bgp-fill' : 'bgp-line'} opacity={s.opacity?.toFixed(2)} />
      ))}
    </svg>
  )
})

/** The chosen pattern behind a view, fainter behind the text column. `page`: the parent scrolls (Home) and the pattern
 * stays put; otherwise it fills its positioned parent (a conversation). */
export function BackgroundPattern({ page }: { page?: boolean }) {
  const id = useBackground()
  const host = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const on = id !== 'plain'
  useLayoutEffect(() => {
    const parent = on ? host.current?.parentElement : null
    if (!parent) return
    const measure = () => setSize((s) => (s.w === parent.clientWidth && s.h === parent.clientHeight ? s : { w: parent.clientWidth, h: parent.clientHeight }))
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(parent)
    return () => ro.disconnect()
  }, [on])
  if (id === 'plain') return null
  return (
    <div ref={host} className={page ? 'bgp bgp-page' : 'bgp'} data-pattern={id} aria-hidden="true">
      <div className="bgp-sheet" style={{ width: size.w, height: size.h }}>
        {size.w > 0 && size.h > 0 && <Drawing id={id} w={size.w} h={size.h} />}
      </div>
    </div>
  )
}

/** A small sample for the settings; stronger than the real one, so the patterns can be told apart. */
export function BackgroundSample({ id }: { id: BackgroundId }) {
  return <span className="bgp-sample">{id !== 'plain' && <Drawing id={id} w={210} h={130} strength={3.2} />}</span>
}
