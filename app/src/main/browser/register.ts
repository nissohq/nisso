// "Use the browser" on the engine side: the profile's `browser.cdp_url` points at the app's relay, and the profile's
// `browser` toolset is on. Written through the injected Runner (`hermes -p <profile> config …`), as the app MCP
// registration does; tests and the dev instance never run the real one (see wiring.ts).
import { readFile } from 'node:fs/promises'
import { profileArgs, type Runner } from '../vault/cli'
import { maskRelayUrl } from './relay-routes'
import { LocalizedError } from '../../shared/i18n/errors'

export const CDP_URL_KEY = 'browser.cdp_url'
export const BROWSER_TOOLSET = 'browser'

export interface ToolsetAdmin {
  toolsets(profile: string): Promise<{ name: string; enabled: boolean }[]>
  setToolset(name: string, enabled: boolean, profile: string): Promise<void>
}

export interface RegisterDeps {
  run: Runner
  admin: ToolsetAdmin
  /** The profile's `.env` text ('' when there is none); only checked for a BROWSER_CDP_URL line. */
  readEnv(profile: string): Promise<string>
}

/** The stored `browser.cdp_url` of a profile ('' when unset). */
export async function readCdpUrl(profile: string, run: Runner): Promise<string> {
  const r = await run([...profileArgs(profile), 'config', 'get', CDP_URL_KEY])
  if (r.code !== 0) return ''
  const v = r.stdout.trim()
  // `config get` prints nothing (or a null marker) for an unset key.
  return v === 'None' || v === 'null' || v === '~' ? '' : v
}

/** A non-empty BROWSER_CDP_URL in the profile's .env wins over browser.cdp_url (the engine's precedence). */
export function envOverrides(envText: string): boolean {
  return envText.split(/\r?\n/).some((l) => {
    const m = /^\s*(?:export\s+)?BROWSER_CDP_URL\s*=\s*(.*)$/.exec(l)
    return !!m && m[1].replace(/^['"]|['"]$/g, '').trim() !== ''
  })
}

/** The `.env` of a profile, through `hermes config env-path` (never its values in a log). */
export async function readProfileEnv(profile: string, run: Runner): Promise<string> {
  const r = await run([...profileArgs(profile), 'config', 'env-path'])
  const path = r.code === 0 ? r.stdout.trim().split(/\r?\n/).at(-1)?.trim() : ''
  if (!path) return ''
  return readFile(path, 'utf8').catch(() => '')
}

export interface BrowserRegistration {
  /** Our url is stored and the browser toolset is on. */
  enabled: boolean
  /** The engine uses another browser despite the config (BROWSER_CDP_URL); the app does not overwrite it. */
  overridden?: 'env'
}

/** What the profile's engine config says about the app's browser. */
export async function readRegistration(profile: string, url: string, deps: RegisterDeps): Promise<BrowserRegistration> {
  const [stored, env, sets] = await Promise.all([
    readCdpUrl(profile, deps.run),
    deps.readEnv(profile).catch(() => ''),
    deps.admin.toolsets(profile).catch(() => [])
  ])
  const toolOn = sets.find((t) => t.name === BROWSER_TOOLSET)?.enabled === true
  const out: BrowserRegistration = { enabled: stored === url && toolOn }
  if (envOverrides(env)) out.overridden = 'env'
  return out
}

/**
 * Turns the app's browser on or off for one profile. On: `browser.cdp_url` = our relay url (only when it differs) and the
 * `browser` toolset on; with a BROWSER_CDP_URL override the config is left alone and `overridden` reported. Off: the url is
 * removed (only when it is ours) and the toolset switched off. A failure throws a Hungarian message without the url.
 */
export async function setRegistration(profile: string, url: string, on: boolean, deps: RegisterDeps): Promise<BrowserRegistration> {
  const pa = profileArgs(profile)
  try {
    const stored = await readCdpUrl(profile, deps.run)
    if (on) {
      if (envOverrides(await deps.readEnv(profile).catch(() => ''))) {
        await deps.admin.setToolset(BROWSER_TOOLSET, true, profile)
        return { enabled: false, overridden: 'env' }
      }
      if (stored !== url) {
        const r = await deps.run([...pa, 'config', 'set', '--force', CDP_URL_KEY, url])
        if (r.code !== 0) throw new Error(`config set exited with ${r.code}`)
      }
      await deps.admin.setToolset(BROWSER_TOOLSET, true, profile)
      return { enabled: true }
    }
    if (stored === url) {
      const r = await deps.run([...pa, 'config', 'unset', CDP_URL_KEY])
      if (r.code !== 0) throw new Error(`config unset exited with ${r.code}`)
    }
    await deps.admin.setToolset(BROWSER_TOOLSET, false, profile)
    return { enabled: false }
  } catch (e) {
    console.warn(`Browser registration failed for profile ${profile}:`, maskRelayUrl(e instanceof Error ? e.message : 'unknown error'))
    throw new LocalizedError(on ? 'browser.enableFailed' : 'browser.disableFailed')
  }
}
