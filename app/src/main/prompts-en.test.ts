// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OWNER_OVERLAY } from '../shared/owner-overlay'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { TaskDetail } from '../shared/home'
import { setCurrentPrefs, type Prefs } from './prefs'
import { replyLanguageLine } from './reply-language'
import { askSeed, taskSeed } from './inbox/discussions'
import { AskService, type AskKanban } from './inbox/asks'
import { InboxActions } from './inbox/actions'
import { inboxSignalsSkillMd } from './skills/inbox-signals-skill'
import { RateLimiter, registerInboxTools, type AnswerRecorder, type AskToolsService } from './mcp/inbox-tools'
import { registerAppTools, type AppToolsService } from './mcp/app-tools'
import { registerDocTools, type DocToolsService } from './mcp/doc-tools'
import { createHome } from './home'
import type { InboxItem } from '../shared/inbox'
import { BOT_TEMPLATES, soulFor } from '../shared/bot-templates'
import { outcomeText, TakeoverService } from './browser/takeover'
import { heldRefusal } from './browser/relay-routes'
import { registerTakeoverTools, type TakeoverToolsService } from './mcp/takeover-tools'
import { createBot } from './bots/create'
import { fakeDeps } from './bots/fakes.test-util'
import type { CreateBotInput } from '../shared/bots'
import { IDENTITY } from '../shared/identity'

const HU = /[áéíóöőúüűÁÉÍÓÖŐÚÜŰ]/

function usePrefs(lang: string, ownerName: string): void {
  setCurrentPrefs({ languageResolved: () => lang, get: () => ({ ownerName, documentRoots: [] }) } as unknown as Prefs)
}
afterEach(() => usePrefs('hu', 'Anna'))

// ASCII fixtures, so any accented letter in a prompt comes from the app's own text.
const detail: TaskDetail = {
  task: { id: 't_42', title: 'Invoice export', status: 'blocked', body: 'Export the invoices.', assignee: 'nim', last_failure_error: 'Timeout' },
  comments: [{ id: 1, task_id: 't_42', author: 'nim', body: 'Started.', created_at: 1000 }],
  events: [{ id: 1, kind: 'blocked', payload: { reason: 'NAV key missing.' }, created_at: 1500 }],
  runs: [{ id: 9, status: 'done', summary: 'Wrote the export.', ended_at: 1400 }]
} as unknown as TaskDetail

/** Every prompt that starts a conversation with a bot. */
const conversationPrompts = (): Record<string, string> => ({
  taskSeed: taskSeed(detail, 'main'),
  questionSeed: taskSeed(detail, 'main', { question: 'Which colour?', taskId: 't_42', board: 'main' }),
  askSeed: askSeed({ question: 'Which colour?', why: 'The shop has two.', askId: 'ask_1' })
})

class MemFile {
  data: unknown = undefined
  read<T>(fb: T): T { return this.data === undefined ? fb : (JSON.parse(JSON.stringify(this.data)) as T) }
  write(v: unknown): void { this.data = JSON.parse(JSON.stringify(v)) }
}
function askSetup() {
  const items: { key: string; closed?: boolean; kind: string }[] = []
  const inbox = { upsertExternal: vi.fn(() => true), resolve: vi.fn(), close: vi.fn(), isHeld: vi.fn(() => false), dropHeld: vi.fn(() => false), blockedSince: vi.fn(() => null), items: () => items as never }
  const kanban = {
    task: vi.fn(async () => ({ status: 'blocked', assignee: null })),
    comment: vi.fn(async (_b: string, _t: string, _x: string) => {}),
    ready: vi.fn(async () => {}),
    boards: vi.fn(async () => ['b'])
  } satisfies AskKanban
  const svc = new AskService({ file: new MemFile() as never, inbox, kanban, now: () => 1_000_000_000_000, newId: () => 'ask_1' })
  return { svc, kanban }
}

async function allToolTexts(): Promise<string[]> {
  const server = new McpServer({ name: 't', version: '1' })
  registerInboxTools(server, {} as AskToolsService, 'seo', new RateLimiter(), {} as AnswerRecorder)
  registerAppTools(server, {} as AppToolsService, 'seo')
  registerDocTools(server, {} as DocToolsService, 'seo', '/home/x')
  registerTakeoverTools(server, {} as TakeoverToolsService, 'seo')
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  const client = new Client({ name: 'c', version: '1' })
  await client.connect(b)
  const tools = (await client.listTools()).tools
  return tools.map((t) => `${t.name}: ${t.description}\n${JSON.stringify(t.inputSchema)}`)
}

describe('replyLanguageLine', () => {
  it('names the owner and the language in English', () => {
    expect(replyLanguageLine('Anna', 'hu')).toBe('Respond to Anna in Hungarian.')
    expect(replyLanguageLine('Alex', 'en')).toBe('Respond to Alex in English.')
    expect(replyLanguageLine('Jean', 'fr')).toBe('Respond to Jean in French.')
  })
})

describe('prompts contain no Hungarian', () => {
  it('conversation prompts and relays are English (owner Alex, language en)', async () => {
    usePrefs('en', 'Alex')
    for (const [name, p] of Object.entries(conversationPrompts())) {
      expect(p, name).not.toMatch(HU)
      expect(p, name).not.toContain('Anna')
    }
    expect(InboxActions.NO_ANSWER_TEXT).not.toMatch(HU)
    expect(InboxActions.NO_ANSWER_TEXT).toContain('Alex')
    expect(inboxSignalsSkillMd('Alex', 'en')).not.toMatch(HU)
  })
  it('MCP tool descriptions and parameter descriptions are English', async () => {
    usePrefs('en', 'Alex')
    const texts = await allToolTexts()
    expect(texts.length).toBeGreaterThan(10)
    for (const t of texts) {
      expect(t).not.toMatch(HU)
      expect(t).not.toContain('Anna')
    }
  })
})

describe('conversation prompts end with the reply-language line', () => {
  it('hu / Anna', () => {
    for (const [name, p] of Object.entries(conversationPrompts())) expect(p.endsWith('\n\nRespond to Anna in Hungarian.'), name).toBe(true)
  })
  it('en / Alex', () => {
    usePrefs('en', 'Alex')
    for (const [name, p] of Object.entries(conversationPrompts())) expect(p.endsWith('\n\nRespond to Alex in English.'), name).toBe(true)
  })
  it('the answer relay and the no-answer text end with it too', async () => {
    const { svc, kanban } = askSetup()
    await svc.ask('seo', { question: 'Q', taskId: 't1' })
    await svc.answer('ask:seo:t1', 'B')
    expect(kanban.comment.mock.calls[0][2].endsWith('\n\nRespond to Anna in Hungarian.')).toBe(true)
    expect(InboxActions.NO_ANSWER_TEXT.endsWith('\n\nRespond to Anna in Hungarian.')).toBe(true)
  })
})

describe('owner text is relayed verbatim', () => {
  const said = 'Igen, a kéket – „árvíztűrő” tükörfúrógép.\nMásodik sor: 1,5 óra.'
  it('an answer to a question', async () => {
    const { svc, kanban } = askSetup()
    await svc.ask('seo', { question: 'Q', taskId: 't1' })
    await svc.answer('ask:seo:t1', said)
    expect(kanban.comment.mock.calls[0][2]).toBe(`Anna's answer to your question (ask_1): ${said}\n\nRespond to Anna in Hungarian.`)
  })
  it('task comments and the ask seed', () => {
    const s = taskSeed({ ...detail, comments: [{ id: 2, task_id: 't_42', author: 'Anna', body: said, created_at: 2 }] } as unknown as TaskDetail, 'main')
    expect(s).toContain(`- Anna: ${said}`)
    expect(askSeed({ question: said, askId: 'ask_1' })).toContain(`Your question: ${said}`)
  })
})

describe('owner text relayed to a bot as a kanban comment ends with the reply-language line', () => {
  const said = 'Csináld a kéket – „árvíztűrő”.\nMásodik sor.'
  const line = '\n\nRespond to Anna in Hungarian.'
  const item = (kind: InboxItem['kind']): InboxItem => ({ key: 'kanban:main:t1', kind, title: 'T', who: 'bot', board: 'main', taskId: 't1', at: 1 })
  function inbox() {
    const http = { send: vi.fn(async () => ({})) }
    const store = { resolve: vi.fn(), close: vi.fn(), snooze: vi.fn(), dismiss: vi.fn(), markSelfActed: vi.fn(), clearSelfActed: vi.fn(), markAnswered: vi.fn() }
    const comments = () => http.send.mock.calls.filter((c) => String((c as unknown[])[1]).endsWith('/comments')).map((c) => ((c as unknown[])[2] as { body: string }).body)
    return { actions: new InboxActions(http as never, store as never), comments, store }
  }

  it('inbox actions: approve note, request changes, reject note, unblock, answer a blocked task', async () => {
    const { actions, comments, store } = inbox()
    await actions.approve(item('approval'), said)
    await actions.requestChanges(item('approval'), said)
    await actions.reject(item('approval'), said)
    await actions.unblock(item('blocked'), said)
    await actions.answerBlocked(item('blocked'), said)
    expect(comments()).toEqual(Array(5).fill(said + line))
    // The inbox keeps the owner's own words, without the line.
    for (const c of store.markAnswered.mock.calls) expect(c[1]).toBe(said)
  })

  it('home: resume with a comment and the task comment; the ask relay passes relay=false (already wrapped)', async () => {
    const http = { get: vi.fn(), send: vi.fn(async () => ({})) }
    const home = createHome(http as never)
    await home.resumeTask('main', 't1', said)
    await home.commentTask('main', 't1', said)
    await home.commentTask('main', 't1', said, false)
    const bodies = http.send.mock.calls.filter((c) => String((c as unknown[])[1]).endsWith('/comments')).map((c) => ((c as unknown[])[2] as { body: string }).body)
    expect(bodies).toEqual([said + line, said + line, said])
  })
})

describe('prompts added by main rounds 24 + 25', () => {
  const req = { id: 'tk_1', profile: 'p', kind: 'sign_in', instruction: '', createdAt: 0, expiresAt: 0, status: 'pending', site: 'business.facebook.com' } as const
  const OUTCOMES = ['done', 'skipped', 'vault', 'expired'] as const
  function takeoverSvc() {
    return new TakeoverService({
      file: new MemFile() as never,
      inbox: { upsertExternal: () => true, close: () => undefined, resolve: () => undefined, items: () => [] } as never,
      pickSession: async () => undefined,
      deliver: async () => 'none',
      setTimer: () => 0,
      clearTimer: () => undefined,
      newId: () => 'tk_1'
    })
  }

  it('takeover outcomes are English, name the owner and end with the reply-language line', () => {
    usePrefs('en', 'Alex')
    for (const o of OUTCOMES) {
      const text = outcomeText(req, o)
      expect(text, o).not.toMatch(HU)
      expect(text, o).not.toContain('Anna')
      expect(text, o).toMatch(new RegExp(`^\\[${IDENTITY.productName}\\] `))
      expect(text.endsWith('\n\nRespond to Alex in English.'), o).toBe(true)
    }
    expect(outcomeText(req, 'skipped')).toContain('Alex')
    expect(outcomeText(req, 'vault')).toContain('browser_vault fill')
    expect(outcomeText(req, 'vault')).toContain('business.facebook.com')
  })

  it('takeover status notes and errors are English', async () => {
    usePrefs('en', 'Alex')
    const svc = takeoverSvc()
    expect(() => svc.status('p')).toThrow(/^You have no takeover request\.$/)
    expect(() => svc.status('p', 'nope')).toThrow(/^No such takeover request/)
    await svc.request('p', { instruction: 'Sign in.', kind: 'sign_in' })
    const v = svc.status('p')
    expect(v.note).not.toMatch(HU)
    expect(v.note).toContain('Alex')
  })

  it('the held-browser refusal is English and names the owner', () => {
    usePrefs('en', 'Alex')
    expect(heldRefusal()).not.toMatch(HU)
    expect(heldRefusal()).toMatch(/^Alex is using this tab right now\./)
  })

  it('template SOULs are English, name the owner and do not freeze a reply language', () => {
    usePrefs('en', 'Alex')
    for (const t of BOT_TEMPLATES) {
      if (t.soul === null) continue
      const s = soulFor(t, 'Piper', 'Alex')!
      expect(s, t.id).not.toMatch(HU)
      expect(s, t.id).toContain('Alex')
      expect(s, t.id).not.toMatch(/\{(name|owner|language|documents)\}/)
      expect(s, t.id).not.toMatch(/\bin (Hungarian|English)\b(?!, use)/)
    }
  })

  it('the bot wizard: the first routine is stored as written (no reply-language line, like a Routines-page job); a template SOUL gets the owner', async () => {
    usePrefs('en', 'Alex')
    const f = fakeDeps()
    const said = 'Nézd át a hetet – „árvíztűrő”.'
    const input: CreateBotInput = {
      id: 'piper', displayName: 'Piper', role: '', blurb: '', source: { kind: 'template', templateId: 'ppc' }, avatar: null,
      soul: '# Piper\n\nYou work for {owner}.', model: { provider: 'anthropic', model: 'm' }, reasoningEffort: null,
      toolsets: {}, keepSkills: null, mcpEnabled: {}, appMcp: false, telegram: null,
      routine: { name: 'Weekly', schedule: '0 8 * * 1', prompt: said }
    }
    await createBot(f.deps, { setAvatar: async () => {}, appMcp: { gate: false, urlFor: () => () => '', register: async () => ({ changed: [], failed: [] }) }, sleep: async () => {} }, input, () => {})
    expect((f.cron.cronCreate as ReturnType<typeof vi.fn>).mock.calls[0][0].prompt).toBe(said)
    expect((f.admin.createProfile as ReturnType<typeof vi.fn>).mock.calls[0][0].soul).toBe('# Piper\n\nYou work for Alex.')
  })
})

describe('no personal literals in the prompts the source defines', () => {
  // The denylist is private (never exported): in the public tree this check is skipped, the export runs it instead.
  const DENYLIST = path.join(__dirname, '..', '..', 'scripts', 'public', 'denylist.txt')
  const EXPORT = path.join(__dirname, '..', '..', 'scripts', 'public', 'export.mjs')

  it.skipIf(!fs.existsSync(DENYLIST))('English prompts, template SOULs and tool texts carry no denylisted term', async () => {
    const exp = (await import(/* @vite-ignore */ EXPORT)) as {
      readDenylist(file: string): string[]
      scan(dir: string, deny: string[], allow?: string[]): { file: string; line: number; term: string }[]
    }
    usePrefs('en', 'Alex')
    const texts: string[] = [
      ...Object.values(conversationPrompts()),
      ...BOT_TEMPLATES.map((t) => soulFor(t, 'Piper', 'Alex') ?? ''),
      ...(await allToolTexts()),
      inboxSignalsSkillMd('Alex', 'en'),
      InboxActions.NO_ANSWER_TEXT
    ]
    // Values an install's private overlay injects at runtime are not source literals.
    const injected = [OWNER_OVERLAY.docExampleProject, OWNER_OVERLAY.toolAliasSlug].filter((v): v is string => !!v)
    const strip = (t: string) => injected.reduce((acc, v) => acc.split(v).join('<overlay>'), t)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompts-deny-'))
    try {
      texts.forEach((t, i) => fs.writeFileSync(path.join(dir, `p${i}.txt`), strip(t)))
      expect(texts.length).toBeGreaterThan(20)
      expect(exp.scan(dir, exp.readDenylist(DENYLIST))).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
