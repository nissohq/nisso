import { useEffect, useState } from 'react'

/** The owner's display name from the app prefs; loaded once, empty until it arrives. */
export function useOwnerName(): string {
  const [name, setName] = useState('')
  useEffect(() => {
    let live = true
    void Promise.resolve(window.nisso.getAppPrefs?.())
      .then((p) => { if (live && p?.ownerName) setName(p.ownerName) })
      .catch(() => {})
    return () => { live = false }
  }, [])
  return name
}
