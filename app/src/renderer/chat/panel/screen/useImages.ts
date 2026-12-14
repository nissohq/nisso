import { useEffect, useRef, useState } from 'react'

/** Data URLs of the engine's own screenshot files (`chatImage`); a path stays loaded once read, nothing is copied or logged. */
export function useImages(profile: string, paths: string[]): (path: string) => string | undefined {
  const [map, setMap] = useState<Record<string, string>>({})
  const asked = useRef(new Set<string>())
  const key = paths.join('\n')
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    for (const p of paths) {
      if (asked.current.has(p)) continue
      asked.current.add(p)
      window.nisso
        .chatImage(p, profile)
        .then((u) => mounted.current && setMap((m) => ({ ...m, [p]: u })))
        .catch(() => asked.current.delete(p))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, profile])
  return (p) => map[p]
}
