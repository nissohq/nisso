import { useEffect, useState } from 'react'

/** For this long after something appeared it cannot be allowed: the click or key was meant for what was there before. */
export const ARM_MS = 1200

/** Whether `key` has been there long enough. */
export function useArmed(key: string | undefined): boolean {
  const [armed, setArmed] = useState<string>()
  useEffect(() => {
    setArmed(undefined)
    if (key === undefined) return
    const timer = setTimeout(() => setArmed(key), ARM_MS)
    return () => clearTimeout(timer)
  }, [key])
  return key !== undefined && armed === key
}
