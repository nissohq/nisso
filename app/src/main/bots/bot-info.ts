import fs from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'
import { botLabel } from '../../shared/main-bot'

/** A profile's folder in the built-in engine's home. */
export const profileHome = (home: string, profile: string): string => (profile === 'default' ? home : join(home, 'profiles', profile))

/** What the engine's own list of the bots says of one, from its file: that list is there only while the engine runs. */
export function botInfo(home: string, profile: string): { name: string; description: string } {
  let o: Record<string, unknown> = {}
  try {
    const v: unknown = parse(fs.readFileSync(join(profileHome(home, profile), 'profile.yaml'), 'utf8'), { logLevel: 'error' })
    if (v !== null && typeof v === 'object') o = v as Record<string, unknown>
  } catch {
    // it has none
  }
  const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  return { name: botLabel(profile, text(o.display_name)), description: text(o.description) }
}
