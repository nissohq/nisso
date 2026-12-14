import type { CuaStatus } from '../../shared/screen'
import { tMain } from '../i18n'

export interface StatusDeps {
  http: { get(path: string, query?: Record<string, string | number | boolean | undefined>): Promise<unknown> }
  /** macOS version shown in "Checked: …" (e.g. 15.4). */
  osVersion: () => string
  now?: () => number
}

const asBool = (v: unknown): boolean => v === true

/** cua-driver's `--version` prints "cua-driver 0.58" or just the number: the card shows the number. */
function driverVersion(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined
  const m = v.match(/(\d+(?:\.\d+)+)/)
  return m ? m[1] : v.trim()
}

/** Computer Use readiness (`GET /api/tools/computer-use/status`), as the Screen tab's permission card shows it. */
export function createScreenStatus(deps: StatusDeps) {
  const now = deps.now ?? Date.now
  return {
    async get(profile?: string): Promise<CuaStatus> {
      const checkedAt = now()
      const os = deps.osVersion() || undefined
      let r: Record<string, unknown>
      try {
        r = ((await deps.http.get('/api/tools/computer-use/status', { profile })) as Record<string, unknown> | null) ?? {}
      } catch {
        return { accessibility: false, screenRecording: false, osVersion: os, hint: tMain('screen.hint.noAnswer'), checkedAt }
      }
      const hint =
        typeof r.error === 'string' && r.error
          ? r.error
          : r.installed === false
            ? tMain('screen.hint.notInstalled')
            : undefined
      const out: CuaStatus = { accessibility: asBool(r.accessibility), screenRecording: asBool(r.screen_recording), checkedAt }
      const v = driverVersion(r.version)
      if (v) out.driverVersion = v
      if (os) out.osVersion = os
      if (hint) out.hint = hint
      return out
    }
  }
}
