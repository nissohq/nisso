import { AuthRefusedError, type DeviceAuth } from '../../shared/bridge/device-auth'
import { encodeError } from '../../shared/i18n/errors'
import type { HostPort } from './host'

/** The app gives one that is good for 3 more minutes at least. */
const KEEP_MS = 60_000
const TIMEOUT_MS = 10_000
const OFFLINE = encodeError('mobile.macOffline')

/** Inside the iPhone app the key is the app's, and so is the pairing: this page only asks it for session tokens. */
export function createHostAuth(host: HostPort): DeviceAuth {
  let paired = true
  let kept: { token: string; until: number } | null = null
  let asking: Promise<string> | null = null
  let isRefused = false
  let last = 0

  function ask(): Promise<string> {
    const id = ++last
    const fresh = isRefused
    isRefused = false
    return new Promise<string>((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer)
        off()
      }
      const timer = setTimeout(() => {
        done()
        reject(new Error(OFFLINE))
      }, TIMEOUT_MS)
      const off = host.on((m) => {
        if (m.type !== 'token' || m.id !== id) return
        done()
        if ('token' in m) resolve(m.token)
        else reject(m.error === 'refused' ? new AuthRefusedError() : new Error(OFFLINE))
      })
      host.post({ type: 'token', id, ...(fresh && { fresh }) })
    })
  }

  return {
    load: async () => {},
    paired: () => paired,
    deviceId: () => null,
    pair: () => Promise.reject(new Error('The app pairs')),
    token() {
      if (!paired) return Promise.reject(new AuthRefusedError())
      if (kept && Date.now() < kept.until) return Promise.resolve(kept.token)
      if (asking) return asking
      const mine = ask().then(
        (token) => {
          // Not one from before `invalidate`.
          if (asking === mine) kept = { token, until: Date.now() + KEEP_MS }
          return token
        }
      )
      asking = mine
      const over = (): void => {
        if (asking === mine) asking = null
      }
      mine.then(over, over)
      return mine
    },
    invalidate() {
      kept = null
      asking = null
      isRefused = true
    },
    async forget() {
      paired = false
      kept = null
    }
  }
}
