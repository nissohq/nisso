import type { CreateExtras } from '../main/bots/create'
import type { Engine } from '../main/engine/types'
import { DEFAULT_MCP_PORT, loadMcpConfig } from '../main/mcp/config'
import { registerAppMcp } from '../main/mcp/register'
import { engineRunner } from '../main/vault/cli'
import { SERVER_ENV } from '../shared/legacy-names'

/** The app's own tools (inbox, projects) for a bot made on this server, from its running brain. */
export function serverAppMcp(dataDir: string, env: NodeJS.ProcessEnv, engine: Engine): Omit<CreateExtras['appMcp'], 'urlFor'> & { urlFor(): (profile: string) => string } {
  return {
    gate: true,
    urlFor: () => {
      const c = loadMcpConfig(dataDir, undefined, Number(env[SERVER_ENV.MCP_PORT]) || DEFAULT_MCP_PORT)
      return (p: string) => `http://127.0.0.1:${c.port}/mcp/${c.secret}/${p}`
    },
    register: (urlFor, profiles) => registerAppMcp(urlFor, profiles, engineRunner(() => engine))
  }
}
