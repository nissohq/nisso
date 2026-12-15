import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { isAbsolute, join } from 'node:path'
import * as z from 'zod'
import { currentOwnerName } from '../prefs'
import { uiNames } from '../reply-language'
import { OWNER_OVERLAY } from '../../shared/owner-overlay'
import type { BotProjects } from '../projects/bots'
import { advertise, projectArg, safe, sessionArg, type Args } from './tool-kit'
import { IDENTITY } from '../../shared/identity'
import { APP_NAMES } from '../../shared/coexist'

export interface DocToolsService {
  botWrite(profile: string, path: string, text: string, note?: string): Promise<{ path: string; hash: string }>
  botAppend(profile: string, path: string, text: string, note?: string): Promise<{ path: string; hash: string }>
}

export type DocProjects = Pick<BotProjects, 'folder'>

export const DOC_TOOL_NAMES = ['doc_write', 'doc_append'] as const

const bad = (m: string): never => {
  throw new Error(m)
}
const text = (v: unknown, name: string): string => (typeof v === 'string' ? v : bad(`${name} must be text.`))
const opt = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : undefined)

/** `~/x` -> `<home>/x`; anything else is passed on (the service refuses relative paths). */
export const expandHome = (p: string, home: string): string => (p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p)

/** The `path` argument's description: the example sits in the identity's own documents folder. */
export const docPathDescription = (): string =>
  `Path of the .md document: absolute or starting with ~/, inside the places shown on the ${uiNames.documents()} page of ${IDENTITY.productName} (the configured document folders, e.g. ~/Documents/${APP_NAMES.documentsFolder}/${OWNER_OVERLAY.docExampleProject ?? 'acme'}/marketing/plan.md). ` +
  'Not writable: another extension, a hidden folder (starting with a dot) or anything pointing there (e.g. ~/.hermes, ~/.claude), CLAUDE.md / AGENTS.md, a symlink, a sensitive file.'

const IN_PROJECT = ' In a conversation that belongs to a project, a relative path is inside the folder of that project.'
const pathField = (projects: boolean) => z.string().describe(docPathDescription() + (projects ? IN_PROJECT : ''))
const noteField = () => z.string().optional().describe(`One short sentence about what you changed (shown next to your name in ${uiNames.history()}).`)

const writeSchema = (projects: boolean) => advertise({ path: pathField(projects), content: z.string().describe('The full new content of the document (markdown). Keep the front matter (--- … ---, icon, cover) if there was one.'), note: noteField() })
const appendSchema = (projects: boolean) => advertise({ path: pathField(projects), text: z.string().describe('Markdown to add to the end of the document (as a new paragraph).'), note: noteField() })

/**
 * Document tools of the app (Documents): the write goes through the app, so the owner sees it live in the editor
 * ("<bot> is editing…", highlighted blocks) and it is attributed to this bot in the document's history. `profile` is
 * the profile of the MCP url path (never a tool argument). Limitation: every profile url carries the same secret, so
 * a bot that knows another profile's name could write under it; the history shows the url's profile.
 * `projects`: only while they are on.
 */
export function registerDocTools(server: McpServer, docs: DocToolsService, profile: string, home: string, projects?: DocProjects): void {
  const owner = currentOwnerName()
  const target = async (a: Args): Promise<string> => {
    const path = expandHome(opt(a.path) ?? bad('The path (path) is missing.'), home)
    const folder = projects && !isAbsolute(path) ? await projects.folder(profile, sessionArg(a), projectArg(a)) : null
    // Joined as text: `..` must reach the service, which refuses it, and not be resolved away.
    return folder ? `${folder}/${path}` : path
  }
  server.registerTool(
    'doc_write',
    {
      description:
        `Overwrites (or creates) one of ${owner}'s .md documents inside the ${uiNames.documents()} places of ${IDENTITY.productName}, in your name. ` +
        `If ${owner} is editing it right now and has unsaved changes, the app does not overwrite theirs: it offers them a comparison. ` +
        `Use this instead of your own file write when you edit ${owner}'s document (so they see that you changed it, and can restore it).`,
      inputSchema: writeSchema(!!projects)
    },
    safe(async (a: Args) => {
      const path = await target(a)
      const r = await docs.botWrite(profile, path, text(a.content, 'content'), opt(a.note))
      return { ok: true, path: r.path }
    })
  )
  server.registerTool(
    'doc_append',
    {
      description: `Appends a new paragraph to the end of one of ${owner}'s .md documents (creates it if there is none), in your name; the app shows it live.`,
      inputSchema: appendSchema(!!projects)
    },
    safe(async (a: Args) => {
      const path = await target(a)
      const r = await docs.botAppend(profile, path, text(a.text, 'text'), opt(a.note))
      return { ok: true, path: r.path }
    })
  )
}
