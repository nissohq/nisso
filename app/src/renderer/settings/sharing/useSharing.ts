import { useCallback, useEffect, useRef, useState } from 'react'
import type { SharingOverview } from '../../../shared/sharing-host'
import { errorText } from '../../ui/errorText'
import { decodeError } from '../../../shared/i18n/errors'

/** The host's state, kept up to date by the app's pushes. */
export function useSharing() {
  const [overview, setOverview] = useState<SharingOverview | null>(null)
  const [failure, setFailure] = useState<unknown>(null)
  /** Numbers the questions; `shown` is the last one whose answer, or something newer, is on the screen. */
  const asked = useRef(0)
  const shown = useRef(0)
  const take = useCallback((o: SharingOverview) => {
    shown.current = asked.current // what was asked for earlier is older
    setOverview(o)
    setFailure(null)
  }, [])
  const reload = useCallback(() => {
    const mine = ++asked.current
    const newest = (then: () => void) => {
      if (mine <= shown.current) return
      shown.current = mine
      then()
    }
    return Promise.resolve()
      .then(() => window.nisso.sharingGet())
      .then(
        (o) => newest(() => (setOverview(o), setFailure(null))),
        (e) => newest(() => setFailure(e ?? ''))
      )
  }, [])
  useEffect(() => {
    void reload()
    return window.nisso.onSharingChanged?.(take)
  }, [reload, take])
  const error = failure === null ? null : errorText(failure)
  /** Another machine is the home: there is nothing to share from here. */
  const notHome = decodeError(failure)?.code === 'sharing.notHome'
  return { overview, error, notHome, reload, take }
}

/** What the owner does, one thing at a time. */
export function useAct() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const running = useRef(false)
  const act = useCallback((fn: () => unknown) => {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError(null)
    void Promise.resolve()
      .then(fn)
      .catch((e) => setError(errorText(e)))
      .finally(() => {
        running.current = false
        setBusy(false)
      })
  }, [])
  return { busy, error, act }
}
