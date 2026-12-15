import { useEffect, useRef } from 'react'

/** What appears under the pointer takes no press for this long: it was meant for what was there before. */
const SETTLE_MS = 500

/** Whether what `key` stands for has been there long enough to be pressed. Null: there is nothing to press. */
export function useSettled(key: string | null): () => boolean {
  const since = useRef(Infinity)
  useEffect(() => {
    since.current = key === null ? Infinity : performance.now()
  }, [key])
  return () => performance.now() - since.current >= SETTLE_MS
}
