import { useEffect } from 'react'

/** Keeps `--kb` at the height the iOS keyboard takes from the layout viewport. */
export function useKeyboardInset(): void {
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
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
