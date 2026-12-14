// The main assistant (the engine's `default` profile): one place for its name, so no view spells it out.
import { IDENTITY } from './identity'

export const MAIN_BOT = 'default'

/** Its name until the user gives it another one. */
export const MAIN_BOT_NAME = IDENTITY.assistantName

/** A profile's shown name: the one it was given, else the main assistant's default name, else the profile's own. */
export function botLabel(profile: string, displayName?: string | null): string {
  const given = displayName?.trim()
  if (profile && profile !== MAIN_BOT) return given || profile
  return given && given !== MAIN_BOT ? given : MAIN_BOT_NAME
}
