import { useEffect, useState } from 'react'

/** Whether this app has sharing at all; false until main has said so. */
export function useSharingAvailable(): boolean {
  const [on, setOn] = useState(false)
  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso.sharingAvailable())
      .then((v) => live && setOn(v === true))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])
  return on
}
