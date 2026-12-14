import { useEffect, useState } from 'react'
import type { MemoryBackend } from '../../shared/engine'

/** The memory of this app: the one just chosen in the wizard, or the one in use. Null until it is known. */
export function useBackend(chosen?: MemoryBackend): MemoryBackend | null {
  const [backend, setBackend] = useState<MemoryBackend | null>(chosen ?? null)
  useEffect(() => {
    if (chosen) return
    let isLive = true
    Promise.resolve()
      .then(() => window.nisso?.engineInfo?.())
      .then((i) => isLive && i && setBackend(i.memoryBackend))
      .catch(() => undefined)
    return () => {
      isLive = false
    }
  }, [chosen])
  return backend
}
