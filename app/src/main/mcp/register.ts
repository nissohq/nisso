import { engineRunner, profileArgs, type Runner } from '../vault/cli'
import { APP_NAMES } from '../../shared/coexist'
import { ownProfiles } from '../../shared/sharing'

export type { Runner }

const KEY = `mcp_servers.${APP_NAMES.appMcp}`

/** The url carries the secret: anything that mentions it shows `/mcp/<secret>` only. */
const masked = (u: string) => u.replace(/\/mcp\/[^/\s]+/g, '/mcp/<secret>')

/**
 * Points every engine profile at its own url of the app's app MCP server (`hermes [-p p] config set --force`), writing only the
 * profiles whose stored url differs. A failing profile is reported and the others continue.
 */
export async function registerAppMcp(
  urlFor: (profile: string) => string,
  profiles: string[],
  run: Runner = engineRunner()
): Promise<{ changed: string[]; failed: string[] }> {
  const changed: string[] = []
  const failed: string[] = []
  // Never in a share: its guest must not reach the owner's app.
  for (const profile of ownProfiles(profiles)) {
    const pa = profileArgs(profile)
    const url = urlFor(profile)
    try {
      const cur = await run([...pa, 'config', 'get', `${KEY}.url`])
      const urlOk = cur.code === 0 && cur.stdout.trim() === url
      let keys: string[][] = [['enabled', 'true'], ['url', url]]
      if (urlOk) {
        const en = await run([...pa, 'config', 'get', `${KEY}.enabled`])
        const enabled = en.code === 0 ? en.stdout.trim().toLowerCase() : ''
        if (enabled === 'false') {
          console.info(`App MCP is disabled by hand in profile ${profile}; leaving it off.`)
          continue
        }
        if (enabled !== '') continue
        keys = [['enabled', 'true']]
      }
      for (const [k, v] of keys) {
        const r = await run([...pa, 'config', 'set', '--force', `${KEY}.${k}`, v])
        if (r.code !== 0) throw new Error(`config set ${k} exited with ${r.code}`)
      }
      changed.push(profile)
    } catch (e) {
      failed.push(profile)
      console.warn(`App MCP registration failed for profile ${profile}:`, masked(e instanceof Error ? e.message : 'unknown error'))
    }
  }
  return { changed, failed }
}
