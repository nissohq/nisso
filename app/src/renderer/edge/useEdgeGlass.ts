import { useEffect, useState } from 'react'
import type { AppPrefs } from '../../shared/admin'
import { EDGE_GLASS_DEFAULT } from '../../shared/edge'

/** How see-through the tab is (Settings › Appearance), 0 to 100; follows the slider while it is pulled. */
export function useEdgeGlass(): number {
  const [glass, setGlass] = useState(EDGE_GLASS_DEFAULT)
  useEffect(() => {
    let live = true
    let pushed = false
    const take = (p: Partial<AppPrefs> | undefined) => setGlass(p?.edgeGlass ?? EDGE_GLASS_DEFAULT)
    const off = window.nisso.onAppPrefs?.((p) => {
      pushed = true
      take(p)
    })
    void Promise.resolve()
      .then(() => window.nisso.getAppPrefs())
      .then((p) => live && !pushed && take(p))
      .catch(() => {})
    return () => {
      live = false
      off?.()
    }
  }, [])
  return glass
}
