// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { AdminError } from '../admin/admin'
import type { CreateBotInput, CreateProgress } from '../../shared/bots'
import { createBot, type CreateExtras } from './create'
import { fakeDeps } from './fakes.test-util'
import { APP_NAMES } from '../../shared/coexist'

const input = (over: Partial<CreateBotInput> = {}): CreateBotInput => ({
  id: 'piper',
  displayName: 'Piper',
  role: 'Google Ads and Meta campaigns',
  blurb: 'Reviews the campaigns every week.',
  source: { kind: 'template', templateId: 'ppc' },
  avatar: null,
  soul: '# Piper\n\nsor\nsor',
  model: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
  reasoningEffort: 'medium',
  toolsets: { web: true, browser: true, terminal: false },
  keepSkills: ['dataviz'],
  mcpEnabled: { clarity: true, gmail: false },
  appMcp: true,
  telegram: { token: '123:abc', allowedUsers: '482113907' },
  routine: { name: 'Weekly campaign report', schedule: '0 8 * * 1', prompt: 'Review it.' },
  ...over
})

function extras(over: Partial<CreateExtras> = {}) {
  const register = vi.fn(async (_u: (p: string) => string, profiles: string[]) => ({ changed: profiles, failed: [] as string[] }))
  const x: CreateExtras = {
    setAvatar: vi.fn(async () => {}),
    appMcp: { gate: true, urlFor: () => (p: string) => `http://127.0.0.1:1/mcp/s/${p}`, register },
    sleep: async () => {},
    ...over
  }
  return { x, register }
}

const run = async (f: ReturnType<typeof fakeDeps>, i: CreateBotInput, x: CreateExtras) => {
  const events: CreateProgress[] = []
  const r = await createBot(f.deps, x, i, (p) => events.push(p))
  return { r, events }
}

describe('createBot', () => {
  it('happy path: every step in order, the profile POST carries the plan’s body', async () => {
    const f = fakeDeps()
    const { x, register } = extras()
    const { r, events } = await run(f, input(), x)
    expect(r.created).toBe(true)
    expect(r.steps.map((s) => `${s.step}:${s.status}`)).toEqual([
      'profile:done', 'soul:done', 'model:done', 'access:done', 'channel:done', 'gateway:done', 'routine:done', 'appMcp:done'
    ])
    expect(r.warnings).toEqual([])
    expect(f.admin.createProfile).toHaveBeenCalledWith({
      name: 'piper',
      description: 'Google Ads and Meta campaigns. Reviews the campaigns every week.',
      soul: '# Piper\n\nsor\nsor',
      clone_from: 'default',
      clone_channels: false,
      keep_skills: ['dataviz'],
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      mirror_credentials: true,
      share_auth: true
    })
    // running then a final state per step, with timings on the final one
    expect(events.filter((e) => e.step === 'profile').map((e) => e.status)).toEqual(['running', 'done'])
    expect(typeof events.find((e) => e.step === 'profile' && e.status === 'done')!.ms).toBe('number')
    expect(events.find((e) => e.step === 'profile' && e.status === 'done')!.detail).toBe('config.yaml, keys copied')
    expect(events.find((e) => e.step === 'soul' && e.status === 'done')!.detail).toBe('SOUL.md · 4 lines')
    expect(f.calls).toContain('setModelEffort medium piper')
    expect(f.calls).toContain('setToolset browser true piper') // was off in the clone
    expect(f.calls).toContain('setToolset terminal false piper')
    expect(f.calls).not.toContain('setToolset web true piper') // already on
    expect(f.calls).toContain('setMcpEnabled gmail false piper')
    expect(f.calls).toContain('updatePlatform telegram piper')
    expect(f.calls).toContain('gatewayStart piper')
    expect(f.calls).toContain('cronCreate Weekly campaign report piper')
    expect(register).toHaveBeenCalledWith(expect.any(Function), ['piper'])
    expect(f.admin.updatePlatform.mock.calls[0][1]).toEqual({ enabled: true, env: { TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_ALLOWED_USERS: '482113907' } })
  })

  it('the Home channel goes into the Telegram env', async () => {
    const f = fakeDeps()
    await run(f, input({ telegramHomeChannel: ' 482113907 ' }), extras().x)
    expect((f.admin.updatePlatform.mock.calls[0][1] as { env: object }).env).toMatchObject({ TELEGRAM_HOME_CHANNEL: '482113907' })
  })

  it('a taken name makes no POST and stops', async () => {
    const f = fakeDeps({ profiles: ['default', 'piper'] })
    const { r } = await run(f, input(), extras().x)
    expect(r.created).toBe(false)
    expect(r.steps[0]).toMatchObject({ step: 'profile', status: 'failed' })
    expect(r.steps[0].detail).toContain('There is already a bot named Piper')
    expect(f.admin.createProfile).not.toHaveBeenCalled()
  })

  it('a name starting with share- makes no POST', async () => {
    const f = fakeDeps()
    const { r } = await run(f, input({ id: 'share-anna', displayName: 'share-anna' }), extras().x)
    expect(r.created).toBe(false)
    expect(r.steps[0]).toMatchObject({ step: 'profile', status: 'failed' })
    expect(f.admin.createProfile).not.toHaveBeenCalled()
  })

  it('an id that does not match the name is refused', async () => {
    const f = fakeDeps()
    const { r } = await run(f, input({ id: 'other' }), extras().x)
    expect(r.created).toBe(false)
    expect(f.admin.createProfile).not.toHaveBeenCalled()
  })

  describe('with an id of its own (an imported bot)', () => {
    const imported = (over: Partial<CreateBotInput> = {}) => input({ id: 'dev-nisso', profileId: 'dev-nisso', displayName: 'Dev', source: { kind: 'empty' }, ...over })
    const tried = async (over: Partial<CreateBotInput>, profiles = ['default']) => {
      const f = fakeDeps({ profiles })
      const { r } = await run(f, imported(over), extras().x)
      return { created: r.created, posts: f.admin.createProfile.mock.calls.length, detail: r.steps[0].detail }
    }

    it('takes the id, also under a name that could not be an id', async () => {
      const f = fakeDeps({ profiles: ['default'] })
      const { r } = await run(f, imported(), extras().x)
      expect(r).toMatchObject({ id: 'dev-nisso', created: true })
      expect(f.admin.createProfile.mock.calls[0][0]).toMatchObject({ name: 'dev-nisso', clone_from: null })
      expect((await tried({ displayName: '日本' })).created).toBe(true)
      expect((await tried({ displayName: 'Test' })).created).toBe(true)
    })

    it('still checks the name', async () => {
      expect(await tried({}, ['default', 'dev'])).toMatchObject({ created: false, posts: 0, detail: expect.stringContaining('Dev') })
      expect(await tried({ displayName: ' ' })).toMatchObject({ created: false, posts: 0 })
    })

    it('refuses an id that is taken, not valid, reserved, a share or not the one of the call', async () => {
      expect(await tried({}, ['default', 'dev-nisso'])).toMatchObject({ created: false, posts: 0 })
      for (const id of ['../x', 'Dev', 'root', 'share-x', 'a--b']) expect(await tried({ id, profileId: id })).toMatchObject({ created: false, posts: 0 })
      expect(await tried({ id: 'other' })).toMatchObject({ created: false, posts: 0 })
    })
  })

  it('the dev guard refuses before any call', async () => {
    const f = fakeDeps()
    f.guard.mockRejectedValueOnce(new AdminError('http', 'bots.devMockOnly'))
    const { r } = await run(f, input(), extras().x)
    expect(r.created).toBe(false)
    expect(r.steps[0].detail).toBe('In developer mode, only against the mock server.')
    expect(f.calls).toEqual([])
  })

  it('a profile error stops every later step', async () => {
    const f = fakeDeps()
    f.admin.createProfile.mockRejectedValueOnce(new AdminError('http', 'admin.engineHttpDetail', { status: 400, detail: "Profile 'piper' already exists" }))
    const { r } = await run(f, input(), extras().x)
    expect(r.created).toBe(false)
    expect(r.steps.map((s) => s.status)).toEqual(['failed', 'pending', 'pending', 'pending', 'pending', 'pending', 'pending', 'pending'])
    expect(f.calls).toEqual(['profiles'])
  })

  it('a Telegram error at the gateway: the rest still runs, created + warning', async () => {
    const f = fakeDeps()
    f.admin.messagingPlatforms.mockResolvedValue([
      { id: 'telegram', name: 'Telegram', description: '', docsUrl: null, enabled: true, configured: true, gatewayRunning: false, state: 'fatal', errorMessage: 'Conflict: terminated by other getUpdates request', envVars: [] }
    ])
    const { r } = await run(f, input(), extras().x)
    expect(r.created).toBe(true)
    const gw = r.steps.find((s) => s.step === 'gateway')!
    expect(gw.status).toBe('failed')
    expect(gw.detail).toContain('another gateway is already listening on this token')
    expect(r.steps.find((s) => s.step === 'routine')!.status).toBe('done')
    expect(r.steps.find((s) => s.step === 'appMcp')!.status).toBe('done')
    expect(r.warnings.some((w) => w.startsWith('Starting the gateway'))).toBe(true)
  })

  it('an engine refusal at the gateway start fails the step at once, in Hungarian (no 20 s wait)', async () => {
    const f = fakeDeps()
    f.admin.gatewayStart.mockRejectedValueOnce(new AdminError('refused', 'bots.gatewayNoOwn', {}, "Profile 'piper' does not get a gateway of its own"))
    const sleep = vi.fn(async () => {})
    const { r } = await run(f, input(), extras({ sleep }).x)
    const gw = r.steps.find((s) => s.step === 'gateway')!
    expect(gw.status).toBe('failed')
    expect(gw.detail).toMatch(/^No separate gateway starts for this bot:/)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('the gateway waits for the channel to connect (polls), then gives up after the limit', async () => {
    const f = fakeDeps()
    f.admin.messagingPlatforms.mockResolvedValue([
      { id: 'telegram', name: 'Telegram', description: '', docsUrl: null, enabled: true, configured: true, gatewayRunning: true, state: 'connecting', errorMessage: null, envVars: [] }
    ])
    const sleep = vi.fn(async () => {})
    const { r } = await run(f, input(), extras({ sleep }).x)
    expect(r.steps.find((s) => s.step === 'gateway')!.status).toBe('failed')
    expect(sleep).toHaveBeenCalledTimes(10)
  })

  it('no channel: channel and gateway are skipped', async () => {
    const f = fakeDeps()
    const { r } = await run(f, input({ telegram: null }), extras().x)
    expect(r.steps.find((s) => s.step === 'channel')!.status).toBe('skipped')
    expect(r.steps.find((s) => s.step === 'gateway')!.status).toBe('skipped')
    expect(f.calls).not.toContain('gatewayStart piper')
  })

  it('appMcp: dev (gate closed) is skipped, no CLI run', async () => {
    const f = fakeDeps()
    const { x, register } = extras()
    const { r } = await run(f, input(), { ...x, appMcp: { ...x.appMcp, gate: false } })
    expect(r.steps.find((s) => s.step === 'appMcp')).toMatchObject({ status: 'skipped', detail: 'skipped (developer mode)' })
    expect(register).not.toHaveBeenCalled()
  })

  it('appMcp: the MCP not running yet is a failed step with the plan’s text', async () => {
    const f = fakeDeps()
    const { x } = extras()
    const { r } = await run(f, input(), { ...x, appMcp: { ...x.appMcp, urlFor: () => null } })
    expect(r.steps.find((s) => s.step === 'appMcp')).toMatchObject({ status: 'failed', detail: 'The app MCP is not running yet; it connects at the next start.' })
  })

  it('appMcp: a clone that inherited the source’s entry has it switched off while the MCP is not up', async () => {
    const f = fakeDeps()
    f.admin.mcpServers.mockResolvedValue([{ name: `${APP_NAMES.appMcp}`, transport: 'http', url: 'http://127.0.0.1:1/mcp/s/default', command: null, enabled: true, tools: null, source: 'config', plugin: null }] as never)
    const { x } = extras()
    const { r } = await run(f, input(), { ...x, appMcp: { ...x.appMcp, urlFor: () => null } })
    expect(r.steps.find((s) => s.step === 'appMcp')!.detail).toContain('I turned the inherited connection off until then.')
    expect(f.calls).toContain(`setMcpEnabled ${APP_NAMES.appMcp} false piper`)
  })

  it('appMcp off: registered, then switched off for the bot', async () => {
    const f = fakeDeps()
    await run(f, input({ appMcp: false }), extras().x)
    expect(f.calls).toContain(`setMcpEnabled ${APP_NAMES.appMcp} false piper`)
  })

  it('empty template: clone_from null, no keep_skills; clone: clone_from the source', async () => {
    const f = fakeDeps()
    await run(f, input({ source: { kind: 'empty' }, keepSkills: null, soul: null, model: null }), extras().x)
    expect(f.admin.createProfile.mock.calls[0][0]).toMatchObject({ clone_from: null, provider: 'anthropic', model: 'claude-opus-5-5' })
    expect(f.admin.createProfile.mock.calls[0][0]).not.toHaveProperty('keep_skills')
    expect(f.admin.createProfile.mock.calls[0][0]).not.toHaveProperty('soul')
    const g = fakeDeps()
    await run(g, input({ source: { kind: 'clone', from: 'vesper' } }), extras().x)
    expect(g.admin.createProfile.mock.calls[0][0]).toMatchObject({ clone_from: 'vesper' })
  })

  it('model error from the create receipt fails the model step only', async () => {
    const f = fakeDeps()
    f.admin.createProfile.mockResolvedValueOnce({ name: 'piper', path: '/p', modelError: 'No API key', warnings: ['skill x missing'] })
    const { r } = await run(f, input(), extras().x)
    expect(r.created).toBe(true)
    expect(r.steps.find((s) => s.step === 'model')).toMatchObject({ status: 'failed', detail: 'No API key' })
    expect(r.warnings).toContain('skill x missing')
  })

  it('shareKeys false sends mirror_credentials and share_auth false', async () => {
    const f = fakeDeps()
    await run(f, input({ shareKeys: false }), extras().x)
    expect(f.admin.createProfile.mock.calls[0][0]).toMatchObject({ mirror_credentials: false, share_auth: false })
  })
})
