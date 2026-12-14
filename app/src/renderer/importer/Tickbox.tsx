import { useEffect, useRef } from 'react'
import type { Tick } from './choice'

/** A checkbox that can also be partly ticked (screen readers get "mixed" from `indeterminate`). */
export function Tickbox({ tick, onToggle, label, disabled, describedBy, id }: { tick: Tick; onToggle: () => void; label?: string; disabled?: boolean; describedBy?: string; id?: string }) {
  const ref = useRef<HTMLInputElement>(null)
  // A click clears the property, so it is set after every render.
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = tick === 'mixed'
  })
  return <input ref={ref} id={id} type="checkbox" className="imp-tick" checked={tick === 'on'} onChange={onToggle} disabled={disabled} aria-label={label} aria-describedby={describedBy} />
}

export const tickOf = (on: boolean): Tick => (on ? 'on' : 'off')
