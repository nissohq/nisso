import { useEffect } from 'react'
import { isHosted } from './platform'

/** Keeps `--kb` at the height the iOS keyboard takes from the layout viewport; nothing in the iPhone app, where the page ends at the keyboard. */
export function useKeyboardInset(): void {
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv || isHosted()) return
    const on = (): void => {
      document.documentElement.style.setProperty('--kb', `${Math.max(0, Math.round(window.innerHeight - vv.height))}px`)
    }
    on()
    vv.addEventListener('resize', on)
    return () => {
      vv.removeEventListener('resize', on)
      document.documentElement.style.removeProperty('--kb')
    }
  }, [])
}
