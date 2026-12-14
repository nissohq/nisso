import { useEffect, useRef, useState } from 'react'

/** A counter that increments whenever `server` goes from 'down' to 'up' (refetch trigger). */
export function useServerRecovery(server: 'up' | 'down'): number {
  const prev = useRef(server)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (prev.current === 'down' && server === 'up') setTick((t) => t + 1)
    prev.current = server
  }, [server])
  return tick
}
