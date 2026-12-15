import { useCallback, useEffect, useState } from 'react'
import { useResumeKey } from '../mobile/resume'

/** The absolute path of the documents folder; '' until it is known. `isFailed`: the last question for it had no answer. */
export function useDocsPlace(): { root: string; isFailed: boolean; retry: () => void } {
  const [root, setRoot] = useState('')
  const [isFailed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  // On the phone the connection can come back later.
  const resumeKey = useResumeKey()
  useEffect(() => {
    let live = true
    setFailed(false)
    void Promise.resolve()
      .then(() => window.nisso.fsPlaces?.())
      .then((places) => {
        if (!live) return
        const path = places?.[0]?.path
        if (path) setRoot(path)
        else setFailed(true)
      })
      .catch(() => live && setFailed(true))
    return () => {
      live = false
    }
  }, [attempt, resumeKey])
  return { root, isFailed, retry: useCallback(() => setAttempt((n) => n + 1), []) }
}

/** Only the path, where there is something to show without it. */
export const useDocsRoot = (): string => useDocsPlace().root

const HOME = /^(?:\/(?:Users|home)\/[^/]+|[A-Za-z]:[\\/]Users[\\/][^\\/]+)(?=[\\/]|$)/

/** The folders of a path as the owner knows them: without those above their own, and "Documents" in their language. */
export function pathParts(path: string, documents: string): string[] {
  const parts = path.replace(HOME, '').split(/[\\/]/).filter(Boolean)
  return parts.map((x, i) => (i === 0 && x === 'Documents' ? documents : x))
}
