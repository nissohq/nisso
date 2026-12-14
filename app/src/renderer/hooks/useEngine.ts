import { useEffect, useState } from 'react'
import type { ConnState, NissoApi } from '../../shared/ipc'

export function useEngine(): { conn: ConnState | null; api: NissoApi } {
  const api = window.nisso
  const [conn, setConn] = useState<ConnState | null>(null)
  useEffect(() => {
    let live = true
    const off = api.onConn((c) => live && setConn(c))
    void api.getConn().then((c) => live && setConn((prev) => prev ?? c))
    return () => {
      live = false
      off()
    }
  }, [api])
  return { conn, api }
}
