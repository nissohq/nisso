import { useEffect, useRef, type MouseEvent, type PointerEvent } from 'react'

/** A finger held this long without moving is a long press. */
const HOLD_MS = 500
/** Moved further than this, it scrolls instead. */
const SLOP_PX = 10

/**
 * The handlers of an element that does something else when it is held: `onLong`. The tap after it does not count. A
 * phone that has a long press of its own (and a mouse's right button) sends `contextmenu`, which counts the same. Off:
 * nothing.
 */
export function useLongPress(onLong: () => void, isOn = true) {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const from = useRef<{ x: number; y: number } | null>(null)
  const fired = useRef(false)
  const onLongRef = useRef(onLong)
  onLongRef.current = onLong
  useEffect(() => () => clearTimeout(timer.current), [])
  if (!isOn) return {}
  const stop = (): void => {
    clearTimeout(timer.current)
    from.current = null
  }
  const fire = (): void => {
    stop()
    fired.current = true
    onLongRef.current()
  }
  return {
    onPointerDown: (e: PointerEvent) => {
      fired.current = false
      if (e.pointerType === 'mouse' && e.button !== 0) return
      stop()
      from.current = { x: e.clientX || 0, y: e.clientY || 0 }
      timer.current = setTimeout(fire, HOLD_MS)
    },
    onPointerMove: (e: PointerEvent) => {
      const at = from.current
      if (at && Math.hypot((e.clientX || 0) - at.x, (e.clientY || 0) - at.y) > SLOP_PX) stop()
    },
    onPointerUp: stop,
    onPointerCancel: stop,
    onPointerLeave: stop,
    onContextMenu: (e: MouseEvent) => {
      e.preventDefault()
      if (!fired.current) fire()
    },
    onClickCapture: (e: MouseEvent) => {
      if (!fired.current) return
      fired.current = false
      e.preventDefault()
      e.stopPropagation()
    }
  }
}
