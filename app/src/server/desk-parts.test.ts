// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ClaudeLogin } from '../main/onboarding/claude-login'
import { useSubscription } from '../main/onboarding/providers'
import type { ClaudeStatus } from '../shared/onboarding'
import { serverClaude } from './claude'
import { serverFiles } from './files'
import { moveToTrash } from './trash'

let d: string
beforeEach(() => void (d = fs.mkdtempSync(join(os.tmpdir(), 'desk-'))))
afterEach(() => fs.rmSync(d, { recursive: true, force: true }))

it('moves to the Trash, two of one name side by side, and says where each came from', async () => {
  const at = join(d, 'a b.md')
  for (const text of ['one', 'two']) {
    fs.writeFileSync(at, text)
    await moveToTrash(at, join(d, 'T'))
  }
  expect(fs.existsSync(at)).toBe(false)
  expect(fs.readFileSync(join(d, 'T/files/a b.md'), 'utf8')).toBe('one')
  expect(fs.readFileSync(join(d, 'T/files/a b.md.2'), 'utf8')).toBe('two')
  expect(fs.readFileSync(join(d, 'T/info/a b.md.2.trashinfo'), 'utf8')).toContain('a%20b.md')
  await expect(moveToTrash(join(d, 'none'), join(d, 'T'))).rejects.toThrow()
  expect(fs.existsSync(join(d, 'T/info/none.trashinfo'))).toBe(false)
})

const status = (o: Partial<ClaudeStatus>): ClaudeStatus => ({ installed: true, outdated: false, loggedIn: false, plan: '', version: '2.1.300', ...o })
const fake = (first: ClaudeStatus) => {
  let now = first
  const claude = { status: async () => now, login: vi.fn(async () => status({ loggedIn: true })), cancel: vi.fn(), loginUrl: () => null, submitCode: () => true } as unknown as ClaudeLogin
  return { claude, set: (s: ClaudeStatus) => void (now = s) }
}

it('signing in to Claude installs it first where it is missing, and the page is not told to install anything', async () => {
  const f = fake(status({ installed: false, version: null }))
  const install = vi.fn(async () => f.set(status({})))
  const s = serverClaude('/x', { claude: f.claude, install })
  expect(await s.status()).toMatchObject({ installed: true, outdated: false, loggedIn: false })
  const [a, b] = await Promise.all([s.login(), s.login()])
  expect(a.loggedIn && b.loggedIn).toBe(true)
  expect(install).toHaveBeenCalledTimes(1)
  expect(f.claude.login).toHaveBeenCalledTimes(1)
})

it('cancelled while it was being installed: no sign-in starts', async () => {
  const f = fake(status({ installed: false }))
  const s = serverClaude('/x', { claude: f.claude, install: async () => (s.cancel(), f.set(status({}))) })
  expect((await s.login()).loggedIn).toBe(false)
  expect(f.claude.login).not.toHaveBeenCalled()
})

it('a subscription becomes the model of the bot that is on screen', async () => {
  const setModel = vi.fn(async () => ({ confirm: false }))
  const admin = { modelOptions: vi.fn(async () => ({ providers: [{ slug: 'openai-codex', models: ['gpt-x'], unavailableModels: [], authenticated: true }] })), setModel }
  await useSubscription({ http: { get: async () => ({ model: 'gpt-x' }) }, admin } as never, 'openai-codex', 'writer').catch(() => undefined)
  expect(admin.modelOptions).toHaveBeenCalledWith('writer', expect.anything())
  expect(setModel).toHaveBeenCalledWith('openai-codex', expect.any(String), true, 'writer')
})

it('shows the owner\'s files and not what the server is made of; a new server has its document folder', async () => {
  for (const n of ['brain', 'engine-pack', 'Notes']) fs.mkdirSync(join(d, n, 'sub'), { recursive: true })
  fs.writeFileSync(join(d, 'engine-pack/plan.md'), 'x')
  fs.writeFileSync(join(d, 'Notes/plan.md'), 'x')
  const docs = join(d, 'Documents/Nisso')
  const f = serverFiles(d, join(d, 'brain'), () => [{ label: 'Nisso', path: docs }, { label: 'Mac', path: join(d, '../elsewhere-of-a-mac') }])
  expect((await f.places()).map((p) => p.path)).toEqual([docs, d])
  expect(fs.existsSync(join(d, '../elsewhere-of-a-mac'))).toBe(false)
  expect((await f.listDir(d, false)).entries.map((e) => e.name).sort()).toEqual(['Documents', 'Notes'])
  expect((await f.listDir(join(d, 'engine-pack'), false)).error).toBeTruthy()
})
