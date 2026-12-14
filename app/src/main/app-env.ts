import { APP_NAMES } from '../shared/coexist'

type Env = Record<string, string | undefined>

/** The app's own env switch `<prefix><suffix>`: NISSO_<suffix> in the private build, NISSO_<suffix> in Nisso. */
export function appEnv(suffix: string, env: Env = process.env): string | undefined {
  return env[`${APP_NAMES.envPrefix}${suffix}`]
}

/** The phone bridge's dev switch: NISSO_MOBILE_<suffix> in the private build, NISSO_MOBILE_<suffix> in Nisso. */
export function mobileEnv(suffix: string, env: Env = process.env): string | undefined {
  return env[`${APP_NAMES.mobileEnvPrefix}${suffix}`]
}

/** Bots can be lent and used everywhere; `<prefix>SHARING=0` turns it off. */
export function sharingAvailable(_isPackaged: boolean, env: Env = process.env): boolean {
  return appEnv('SHARING', env) !== '0'
}
