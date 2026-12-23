import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import * as z from 'zod'
import { currentOwnerName } from '../prefs'
import { uiNames } from '../reply-language'
import type { BotProjects } from '../projects/bots'
import { advertise, projectArg, safe, sessionArg, type Args } from './tool-kit'
import { IDENTITY } from '../../shared/identity'

export interface BotApp {
  slug: string
  title: string
  version: number
  url: string | null
  updated_at: string
}

export interface AppToolsService {
  publishApp(profile: string, input: { path: string; title: string; slug?: string; note?: string; service?: number }): Promise<{ slug: string; title: string; version: number; url: string | null }>
  listApps(profile: string): BotApp[]
  unpublishApp(profile: string, slug: string): Promise<void>
}

export type AppProjects = Pick<BotProjects, 'appMade'>

export const APP_TOOL_NAMES = ['publish_app', 'list_apps', 'unpublish_app'] as const

const bad = (m: string): never => { throw new Error(m) }
const str = (v: unknown, name: string): string | undefined => {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') return bad(`${name} must be text.`)
  return v.trim() === '' ? undefined : v.trim()
}

const publishSchema = (owner: string) => advertise({
  path: z.string().describe('Folder of the finished page (an index.html in it is required). It must be inside your own workspace; a relative path is relative to your profile folder. It cannot contain "..", a symlink or a dot file (.env).'),
  title: z.string().describe(`Title of the app, as ${owner} sees it (non-empty).`),
  slug: z.string().optional().describe('Short, lowercase id for the address. Publishing again with the same slug makes a new version, on the same link. You cannot overwrite another bot\'s app.'),
  note: z.string().optional().describe('Short note for this version (what changed).'),
  service_port: z.number().optional().describe('For live data or a refresh button: the port of your own service on 127.0.0.1, which must keep running. The page reaches it at the relative address "_live/": fetch("_live/refresh", {method: "POST"}) is POST /refresh there. Give it with every new version; without it the page has only the data it was published with.')
})
const UNPUBLISH_SCHEMA = advertise({ slug: z.string().describe('Id of your own app (list_apps).') })

/** `projects`: only while they are on. A new app then belongs to the project of the conversation it was made in. */
export function registerAppTools(server: McpServer, apps: AppToolsService, profile: string, projects?: AppProjects): void {
  const owner = currentOwnerName()
  server.registerTool(
    'publish_app',
    {
      description:
        `Publishes a small web app (a static page) on ${owner}'s computer: a copy of the folder goes, as a new, unchangeable version, to the "${uiNames.publishedApps()}" page of ${IDENTITY.productName}, where ${owner} opens it and can install it. ` +
        `Only available on this computer (local link), not public. First ask ${owner} (ask_owner) whether you may publish, and NEVER publish a secret (key, token, password, personal data). ` +
        'Limit: at most 25 MB and 500 files, index.html is required, no symlinks and no dot files; content that looks like a secret is refused. ' +
        'The page can connect to nothing but its own files, not to http://127.0.0.1 either, and opens no window. If it has to show fresh data, give service_port and fetch from "_live/"; do not publish a refresh button that cannot work. ' +
        `Publishing again with the same slug makes a new version on the same link (${IDENTITY.productName} keeps the last 10).`,
      inputSchema: publishSchema(owner)
    },
    safe(async (a: Args) => {
      const path = str(a.path, 'path') ?? bad('The folder path (path) is missing.')
      const title = str(a.title, 'title') ?? bad('The app title cannot be empty.')
      const service = a.service_port ?? undefined
      if (service !== undefined && typeof service !== 'number') bad('service_port must be a number.')
      const r = await apps.publishApp(profile, { path, title, slug: str(a.slug, 'slug'), note: str(a.note, 'note'), ...(service === undefined ? {} : { service: service as number }) })
      // It is published already: the project must not turn that into an error.
      await projects?.appMade(profile, sessionArg(a), r, projectArg(a)).catch((e) => console.error('[projects] an app could not be linked', e instanceof Error ? e.message : e))
      return { ...r, note: r.url ? `Works only on ${owner}'s computer. The app's data stays on their computer.` : `${owner} opens it on the "${uiNames.publishedApps()}" page of ${IDENTITY.productName}; it has no link.` }
    })
  )

  server.registerTool(
    'list_apps',
    {
      description: 'Your (this profile\'s) published apps: slug, title, current version, local link. You do not see the apps of other bots.',
      inputSchema: advertise({})
    },
    safe(() => ({ apps: apps.listApps(profile) }))
  )

  server.registerTool(
    'unpublish_app',
    {
      description: `Withdraws (deletes) one of your own published apps. You cannot touch another bot's app; ${owner} can delete anything from the app's interface.`,
      inputSchema: UNPUBLISH_SCHEMA
    },
    safe(async (a: Args) => {
      const slug = str(a.slug, 'slug') ?? bad('The app id (slug) is missing.')
      await apps.unpublishApp(profile, slug)
      return { ok: true }
    })
  )
}
