import { adminErrorText, type Toolset } from '../../shared/admin'
import { WORK_PLACES, placeToToolsets, toolsetsToPlace, type WorkPlace } from '../../shared/screen'
import { LocalizedError } from '../../shared/i18n/errors'
import { tMain } from '../i18n'

export interface PlaceDeps {
  toolsets(profile?: string): Promise<Toolset[] | null>
  setToolset(name: string, enabled: boolean, profile: string): Promise<void>
  /**
   * The `browser` part goes through "Use the browser" (toolset + browser.cdp_url together, decision 7); without it
   * the toolset alone is switched (tests, before the browser started).
   */
  setBrowser?(profile: string, on: boolean): Promise<void>
}

const NAMES = ['browser', 'computer_use'] as const

/** "Where it works": the bot's default place, kept as the `browser` and `computer_use` toolsets (decision 7). */
export function createPlace(deps: PlaceDeps) {
  const read = async (profile: string): Promise<Record<(typeof NAMES)[number], boolean | undefined>> => {
    const list = (await deps.toolsets(profile)) ?? []
    const flag = (n: string) => list.find((t) => t.name === n)?.enabled
    return { browser: flag('browser'), computer_use: flag('computer_use') }
  }
  const write = (n: (typeof NAMES)[number], on: boolean, profile: string): Promise<void> =>
    n === 'browser' && deps.setBrowser ? deps.setBrowser(profile, on) : deps.setToolset(n, on, profile)
  return {
    async get(profile: string): Promise<WorkPlace> {
      const cur = await read(profile)
      return toolsetsToPlace({ browser: cur.browser === true, computer_use: cur.computer_use === true })
    },
    /** Resolves with the place now in effect; a failing write is rolled back and rejected. */
    async set(profile: string, place: WorkPlace): Promise<WorkPlace> {
      if (typeof profile !== 'string' || !profile.trim()) throw new LocalizedError('ipc.missingProfile')
      if (!WORK_PLACES.includes(place)) throw new LocalizedError('screen.unknownPlace')
      const want = placeToToolsets(place)
      const cur = await read(profile)
      for (const n of NAMES) if (want[n] && cur[n] === undefined) throw new LocalizedError('screen.toolsetUnavailable', { name: n })
      const todo = NAMES.filter((n) => cur[n] !== undefined && cur[n] !== want[n])
      const done: (typeof NAMES)[number][] = []
      try {
        for (const n of todo) {
          await write(n, want[n], profile)
          done.push(n)
        }
      } catch (e) {
        for (const n of done.reverse()) await write(n, !want[n], profile).catch(() => {})
        throw new LocalizedError('screen.settingFailed', { reason: adminErrorText(e, (k, o) => tMain(k, o)) || tMain('errors.screen.unknownReason') })
      }
      return place
    }
  }
}
