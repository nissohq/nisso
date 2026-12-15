import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import * as z from 'zod'
import { IDENTITY } from '../../shared/identity'
import { cleanProjectDescription, cleanProjectName, PROJECT_LIMITS, type ProjectItemKind } from '../../shared/projects'
import { currentOwnerName } from '../prefs'
import type { BotProjects } from '../projects/bots'
import type { RateLimiter } from './inbox-tools'
import { advertise, projectArg, safe, sessionArg, type Args } from './tool-kit'

/** All that a bot can do with projects. It must never get a way to create one or to decide on a proposal. */
export type ProjectToolsService = Pick<BotProjects, 'list' | 'propose' | 'add' | 'overview' | 'search' | 'readConversation' | 'jobRuns' | 'task'>

export const PROJECT_TOOL_NAMES = [
  'list_projects',
  'propose_project',
  'add_to_project',
  'project_overview',
  'search_project_conversations',
  'read_project_conversation',
  'read_project_job_runs',
  'read_project_task'
] as const

const KINDS: readonly ProjectItemKind[] = ['session', 'job', 'app', 'task']
const MAX_ENTRIES = 50
const MAX_ENTRY = 1000

const bad = (m: string): never => {
  throw new Error(m)
}
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

function entries(v: unknown, name: string): string[] {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v) || v.some((x) => !text(x) || text(x).length > MAX_ENTRY || text(x).includes('\0'))) return bad(`${name} must be a list of texts.`)
  return v.length > MAX_ENTRIES ? bad(`${name} can have at most ${MAX_ENTRIES} entries.`) : [...new Set(v.map(text))]
}

// `context`: the engine tells which conversation calls; without that, nothing may be said of "this conversation".
const proposeSchema = (context: boolean) =>
  advertise({
    name: z.string().describe(`Name of the project (1–${PROJECT_LIMITS.name} characters).`),
    description: z.string().describe(`What the project is about, its goal and what every bot that works in it must know (at most ${PROJECT_LIMITS.description} characters).`),
    ...(context ? { include_this_conversation: z.boolean().optional().describe('This conversation should be in the project.') } : {}),
    documents: z.array(z.string()).optional().describe('Documents that should be moved into the project\'s folder: their paths, inside the documents folder.'),
    tasks: z.array(z.string()).optional().describe('Kanban tasks that should be in the project: their ids (t_…), or <board>/<id>.')
  })
const addSchema = (context: boolean) =>
  advertise({
    project_id: z.string().describe('Id of the project (list_projects).'),
    kind: z.enum(['session', 'job', 'app', 'task']).describe('session = a conversation of yours, job = a scheduled job of yours, app = an app that you published, task = a kanban task'),
    key: z.string().optional().describe(`Id of the conversation, job or task, or the slug of the app.${context ? ' Without it, with kind session: this conversation.' : ''}`)
  })

/** The `project` argument of the read tools. */
const targetSchema = (context: boolean) => ({
  project: z
    .string()
    .optional()
    .describe(`Id or name of the project (list_projects).${context ? ' Without it: the project of this conversation.' : ''}`)
})
const projectText = (a: Args): string | undefined => text(a.project) || undefined

/** A message id of `before` or `around`; a number, or its digits. */
function messageId(v: unknown, name: string): number | undefined {
  if (v === undefined || v === null || v === '') return undefined
  const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : bad(`${name} must be the id of a message (a whole number).`)
}

/** `context`: `ProjectsState.projectContext`. */
export function registerProjectTools(server: McpServer, projects: ProjectToolsService, profile: string, limiter: RateLimiter, context: boolean): void {
  const owner = currentOwnerName()
  server.registerTool(
    'list_projects',
    {
      description:
        `${owner}'s projects in ${IDENTITY.productName}: id, name, description, documents folder and task board (null: none yet).` +
        (context ? ' this_conversation is the id of the project that this conversation is in, or null.' : ''),
      inputSchema: advertise({})
    },
    safe((a: Args) => projects.list(profile, sessionArg(a), projectArg(a)))
  )
  server.registerTool(
    'propose_project',
    {
      description:
        `Proposes a new project to ${owner}: it shows up as a card, where they can create, change or reject it. ` +
        `This does not create the project. Only ${owner} can, by pressing the button on the card. Never say that the project exists before list_projects shows it. ` +
        'A newer proposal of yours with the same name replaces the old one. At most 10 calls per hour.',
      inputSchema: proposeSchema(context)
    },
    safe(async (a: Args) => {
      const name = cleanProjectName(a.name)
      if (!name || name.length > PROJECT_LIMITS.name) bad(`The name must be 1 to ${PROJECT_LIMITS.name} characters.`)
      if (a.description !== undefined && a.description !== null && typeof a.description !== 'string') bad('The description must be text.')
      const description = cleanProjectDescription(a.description).trim()
      if (description.length > PROJECT_LIMITS.description) bad(`The description can be at most ${PROJECT_LIMITS.description} characters.`)
      const input = { name, description, withConversation: a.include_this_conversation === true, documents: entries(a.documents, 'documents'), tasks: entries(a.tasks, 'tasks') }
      if (limiter.full(profile)) bad(`You have already proposed 10 projects to ${owner} this hour. Do not try again now.`)
      // Taken before the wait, so that calls at once cannot pass the limit; a failed call gives it back.
      limiter.hit(profile)
      try {
        const { id } = await projects.propose(profile, sessionArg(a), input)
        return { proposal_id: id, status: 'waiting_for_owner' }
      } catch (e) {
        limiter.release(profile)
        throw e
      }
    })
  )
  server.registerTool(
    'add_to_project',
    {
      description:
        `Puts ${context ? 'this conversation, or ' : ''}a conversation, scheduled job or published app of your own, or a kanban task, into a project that exists. Use it when ${owner} asks for it. ` +
        'An item is in one project at most, so it leaves the one that it was in.',
      inputSchema: addSchema(context)
    },
    safe(async (a: Args) => {
      const id = text(a.project_id) || bad('The project id (project_id) is missing.')
      const kind = KINDS.find((k) => k === a.kind) ?? bad('kind must be session, job, app or task.')
      const r = await projects.add(profile, sessionArg(a), id, kind, text(a.key) || undefined)
      return { ok: true, project: r.project }
    })
  )
  server.registerTool(
    'project_overview',
    {
      description:
        'What a project holds: its conversations, documents, kanban tasks, scheduled jobs and apps, at most 30 of each (more: how many were left out). ' +
        'could_not_read names what could not be read now: its list may be short. ' +
        'The keys that it gives are what the other project tools take (search_project_conversations, read_project_conversation, read_project_job_runs, read_project_task).',
      inputSchema: advertise(targetSchema(context))
    },
    safe((a: Args) => projects.overview(profile, sessionArg(a), projectArg(a), projectText(a)))
  )
  server.registerTool(
    'search_project_conversations',
    {
      description:
        'Searches the text of the project\'s conversations, of every bot in it. Gives at most 10 hits, newest first: the conversation\'s key, title, bot and the matching snippet. ' +
        'Read one with read_project_conversation. could_not_read names what could not be searched now.',
      inputSchema: advertise({ query: z.string().describe('The words to look for.'), ...targetSchema(context) })
    },
    safe((a: Args) => projects.search(profile, sessionArg(a), projectArg(a), text(a.query), projectText(a)))
  )
  server.registerTool(
    'read_project_conversation',
    {
      description:
        'Reads one of the project\'s conversations: at most 20 messages, oldest first, without tool calls; a long message is cut to 1500 characters. ' +
        'Without before or around: the latest ones. earlier: there are older ones; to read them, give the id of the first message as before.',
      inputSchema: advertise({
        key: z.string().describe('The conversation\'s key, <bot>/<id>, from project_overview or search_project_conversations.'),
        before: z.number().int().optional().describe('The messages before this message id.'),
        around: z.number().int().optional().describe('The messages around this message id.'),
        ...targetSchema(context)
      })
    },
    safe((a: Args) => {
      const key = text(a.key) || bad('The conversation\'s key (key) is missing.')
      const o = { before: messageId(a.before, 'before'), around: messageId(a.around, 'around') }
      return projects.readConversation(profile, sessionArg(a), projectArg(a), key, Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)), projectText(a))
    })
  )
  server.registerTool(
    'read_project_job_runs',
    {
      description:
        'The latest 5 runs of one of the project\'s scheduled jobs: when it started and ended, whether it is still running, its status (running, failed, ok, or ended when the engine does not tell), ' +
        'and its output (what the bot said last in that run, else a preview of it), cut to 3000 characters. Use it to see what earlier runs did.',
      inputSchema: advertise({ key: z.string().describe('The job\'s key, <bot>/<job id>, from project_overview.'), ...targetSchema(context) })
    },
    safe((a: Args) => projects.jobRuns(profile, sessionArg(a), projectArg(a), text(a.key) || bad('The job\'s key (key) is missing.'), projectText(a)))
  )
  server.registerTool(
    'read_project_task',
    {
      description:
        'One of the project\'s kanban tasks: title, body (cut to 4000 characters), column, assignee and its latest 20 comments, oldest first; a long comment is cut to 1500 characters.',
      inputSchema: advertise({ key: z.string().describe('The task\'s key, <board>/<id>, from project_overview.'), ...targetSchema(context) })
    },
    safe((a: Args) => projects.task(profile, sessionArg(a), projectArg(a), text(a.key) || bad('The task\'s key (key) is missing.'), projectText(a)))
  )
}
