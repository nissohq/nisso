// @vitest-environment node
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import { CHANNELS_MARKER, CHANNELS_NOTICE_KEY, channelsCleanupPending, cleanupChannels, raiseChannelsNotice, startChannelsCleanup, type CleanupCron } from './channels-cleanup'
import type { EngineStatus } from '../shared/engine'
import { tMain } from '../main/i18n'
import type { InboxItem } from '../shared/inbox'

let root: string
let home: string
let dataDir: string
const TOKEN = 'secret-123456:ABCDEF'

const write = (p: string, text: string) => {
  fs.mkdirSync(join(p, '..'), { recursive: true })
  fs.writeFileSync(p, text)
}
const read = (p: string) => fs.readFileSync(p, 'utf8')

const ENV = [
  '# keys',
  'OPENAI_API_KEY=sk-keep',
  `TELEGRAM_BOT_TOKEN=${TOKEN}`,
  'export DISCORD_BOT_TOKEN="multi',
  'line"',
  '  SLACK_APP_TOKEN = xapp',
  'API_SERVER_KEY=keep-api',
  'GATEWAY_ALLOWED_USERS=1,2',
  'TWILIO_AUTH_TOKEN=twsecret',
  'NTFY_TOKEN=ntsecret',
  'RELAY_ALLOWED_USERS=7',
  'GATEWAY_RELAY_URL=wss://relay',
  'WEBHOOK_SECRET=keep-hook',
  "ANTHROPIC_API_KEY='x=y'",
  ''
].join('\n')
const KEPT_ENV = ['# keys', 'OPENAI_API_KEY=sk-keep', 'API_SERVER_KEY=keep-api', 'WEBHOOK_SECRET=keep-hook', "ANTHROPIC_API_KEY='x=y'", ''].join('\n')

const CONFIG = `# my config
model:
  default: x   # a comment
platforms:
  telegram:
    enabled: true
  discord:
    enabled: false
  api_server:
    enabled: true
  webhook:
    enabled: true
  ntfy:
    enabled: true
  relay:
    enabled: true
gateway:
  relay_url: wss://relay
  other: 1
memory:
  provider: builtin
`

function jobsFake(jobs: Record<string, { id: string; deliver?: unknown; failure_deliver?: unknown }[]>) {
  const updates: { profile: string; id: string; patch: Record<string, unknown> }[] = []
  const cron: CleanupCron = {
    jobs: async (profile) => (jobs[profile] ?? []).map((j) => ({ ...j, profile }) as never),
    update: async (profile, id, patch) => {
      updates.push({ profile, id, patch })
    }
  }
  return { cron, updates }
}

beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), 'nisso-channels-'))
  home = join(root, 'engine-home')
  dataDir = join(root, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  write(join(home, '.env'), ENV)
  write(join(home, 'config.yaml'), CONFIG)
  write(join(home, 'platforms', 'pairing', 'telegram.json'), '{"x":1}')
  write(join(home, 'pairing', 'discord-approved.json'), '{}')
  write(join(home, 'profiles', 'nim', '.env'), `OPENAI_API_KEY=a\nTELEGRAM_BOT_TOKEN=${TOKEN}\n`)
  write(join(home, 'profiles', 'nim', 'config.yaml'), 'platforms:\n  slack:\n    enabled: true\n')
  write(join(home, 'profiles', 'clean', '.env'), 'OPENAI_API_KEY=b\n')
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('cleanupChannels', () => {
  it('removes the channel variables and keeps the other lines byte for byte', async () => {
    const { cron } = jobsFake({})
    await cleanupChannels({ home, dataDir, cron, log: () => {} })
    expect(read(join(home, '.env'))).toBe(KEPT_ENV)
    expect(read(join(home, 'profiles', 'nim', '.env'))).toBe('OPENAI_API_KEY=a\n')
    expect(read(join(home, 'profiles', 'clean', '.env'))).toBe('OPENAI_API_KEY=b\n')
  })

  it('keeps what is not a channel token: a variable the config uses (an MCP server, a key name), the engine\'s other GATEWAY_ settings, the kept Graph webhook\'s credentials', async () => {
    const env = [
      `TELEGRAM_BOT_TOKEN=${TOKEN}`,
      'SLACK_BOT_TOKEN=xoxb-mcp',
      'SLACK_APP_TOKEN=xapp-channel',
      'TWILIO_ACCOUNT_SID=ACtel',
      'TWILIO_AUTH_TOKEN=twsecret',
      'GATEWAY_PROXY_URL=http://proxy',
      'GATEWAY_ALLOW_ALL_USERS=true',
      'GATEWAY_RELAY_TOKEN=rt',
      'MSGRAPH_CLIENT_SECRET=graph',
      'MSGRAPH_WEBHOOK_SECRET=hook',
      ''
    ].join('\n')
    const config = [
      'platforms:',
      '  telegram:',
      '    token: ${TELEGRAM_BOT_TOKEN}',
      '  slack:',
      '    app_token: ${SLACK_APP_TOKEN}',
      'mcp_servers:',
      '  slack:',
      '    command: npx',
      '    env:',
      '      SLACK_BOT_TOKEN: ${env:SLACK_BOT_TOKEN}',
      'tools:',
      '  phone:',
      '    sid_env: TWILIO_ACCOUNT_SID',
      ''
    ].join('\n')
    write(join(home, '.env'), env)
    write(join(home, 'config.yaml'), config)
    await cleanupChannels({ home, dataDir, cron: jobsFake({}).cron, log: () => {} })
    expect(read(join(home, '.env')).split('\n')).toEqual(['SLACK_BOT_TOKEN=xoxb-mcp', 'TWILIO_ACCOUNT_SID=ACtel', 'GATEWAY_PROXY_URL=http://proxy', 'MSGRAPH_CLIENT_SECRET=graph', 'MSGRAPH_WEBHOOK_SECRET=hook', ''])
    expect(parse(read(join(home, 'config.yaml')))).toMatchObject({ platforms: {}, mcp_servers: { slack: { env: { SLACK_BOT_TOKEN: '${env:SLACK_BOT_TOKEN}' } } } })
  })

  it('removes the messaging platforms from config.yaml, keeps the other keys and comments', async () => {
    const { cron } = jobsFake({})
    await cleanupChannels({ home, dataDir, cron, log: () => {} })
    const text = read(join(home, 'config.yaml'))
    expect(text).toContain('# my config')
    expect(text).toContain('# a comment')
    expect(parse(text)).toEqual({ model: { default: 'x' }, platforms: { api_server: { enabled: true }, webhook: { enabled: true } }, gateway: { other: 1 }, memory: { provider: 'builtin' } })
    expect(parse(read(join(home, 'profiles', 'nim', 'config.yaml')))).toEqual({ platforms: {} })
  })

  it('deletes the pairing files', async () => {
    const { cron } = jobsFake({})
    await cleanupChannels({ home, dataDir, cron, log: () => {} })
    expect(fs.readdirSync(join(home, 'platforms', 'pairing'))).toEqual([])
    expect(fs.readdirSync(join(home, 'pairing'))).toEqual([])
  })

  it('moves every channel delivery of the jobs to the app', async () => {
    const { cron, updates } = jobsFake({
      default: [
        { id: 'a', deliver: 'telegram' },
        { id: 'b', deliver: 'local' },
        { id: 'c', deliver: 'local,origin', failure_deliver: 'discord:123' },
        { id: 'd', deliver: 'local', failure_deliver: 'local' },
        { id: 'e', deliver: ['slack', 'local'] }
      ],
      nim: [{ id: 'f', deliver: 'origin' }]
    })
    const r = await cleanupChannels({ home, dataDir, cron, log: () => {} })
    expect(updates).toEqual([
      { profile: 'default', id: 'a', patch: { deliver: 'local' } },
      { profile: 'default', id: 'c', patch: { deliver: 'local', failure_deliver: '' } },
      { profile: 'default', id: 'e', patch: { deliver: 'local' } },
      { profile: 'nim', id: 'f', patch: { deliver: 'local' } }
    ])
    // 9 variables (8 + 1), 5 platforms and the relay's address, 2 pairing files, 4 jobs
    expect(r).toEqual({ removed: 21, already: false })
  })

  it('writes the marker; a second run says already and changes nothing', async () => {
    const { cron, updates } = jobsFake({ default: [{ id: 'a', deliver: 'telegram' }] })
    await cleanupChannels({ home, dataDir, cron, log: () => {} })
    expect(fs.existsSync(join(dataDir, CHANNELS_MARKER))).toBe(true)
    write(join(home, '.env'), `TELEGRAM_BOT_TOKEN=${TOKEN}\n`)
    const notice = vi.fn()
    const again = await cleanupChannels({ home, dataDir, cron, log: () => {}, notice })
    expect(again).toEqual({ removed: 0, already: true })
    expect(read(join(home, '.env'))).toBe(`TELEGRAM_BOT_TOKEN=${TOKEN}\n`)
    expect(updates).toHaveLength(1)
    expect(notice).not.toHaveBeenCalled()
  })

  it('a crash after the .env step, then a rerun finishes the rest', async () => {
    const { cron } = jobsFake({ default: [{ id: 'a', deliver: 'telegram' }] })
    const real = fs.renameSync
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('config.yaml')) throw new Error('crash')
      return real(from, to)
    })
    await expect(cleanupChannels({ home, dataDir, cron, log: () => {} })).rejects.toThrow('crash')
    expect(read(join(home, '.env'))).toBe(KEPT_ENV)
    expect(read(join(home, 'config.yaml'))).toBe(CONFIG)
    spy.mockRestore()
    const notice = vi.fn()
    const r = await cleanupChannels({ home, dataDir, cron, log: () => {}, notice })
    expect(r.already).toBe(false)
    expect(parse(read(join(home, 'config.yaml'))).platforms).toEqual({ api_server: { enabled: true }, webhook: { enabled: true } })
    expect(fs.readdirSync(join(home, 'pairing'))).toEqual([])
    expect(notice).toHaveBeenCalledTimes(1)
    expect((await cleanupChannels({ home, dataDir, cron, log: () => {} })).already).toBe(true)
  })

  it('without the engine it does the file steps, and the jobs the next time', async () => {
    const notice = vi.fn()
    const r = await cleanupChannels({ home, dataDir, cron: null, log: () => {}, notice })
    expect(r).toEqual({ removed: 17, already: false })
    expect(read(join(home, '.env'))).toBe(KEPT_ENV)
    expect(notice).toHaveBeenCalledTimes(1)
    const down: CleanupCron = { jobs: async () => Promise.reject(new Error('ECONNREFUSED')), update: async () => {} }
    expect((await cleanupChannels({ home, dataDir, cron: down, log: () => {}, notice })).already).toBe(false)
    const { cron, updates } = jobsFake({ default: [{ id: 'a', deliver: 'telegram' }] })
    const later = await cleanupChannels({ home, dataDir, cron, log: () => {}, notice })
    expect(later).toEqual({ removed: 1, already: false })
    expect(updates).toHaveLength(1)
    // Told once, even though the jobs came later.
    expect(notice).toHaveBeenCalledTimes(1)
    expect((await cleanupChannels({ home, dataDir, cron, log: () => {} })).already).toBe(true)
  })

  it('a quote that never closes drops only its own line', async () => {
    write(join(home, '.env'), `A_KEY=1\nTELEGRAM_BOT_TOKEN="${TOKEN}\nOPENAI_API_KEY=sk-keep\nB_KEY="x"\n`)
    await cleanupChannels({ home, dataDir, cron: null, log: () => {} })
    expect(read(join(home, '.env'))).toBe('A_KEY=1\nOPENAI_API_KEY=sk-keep\nB_KEY="x"\n')
  })

  it('removed: 0 raises no notice', async () => {
    fs.rmSync(home, { recursive: true, force: true })
    write(join(home, '.env'), 'OPENAI_API_KEY=x\n')
    const { cron } = jobsFake({ default: [{ id: 'a', deliver: 'local' }] })
    const notice = vi.fn()
    expect(await cleanupChannels({ home, dataDir, cron, log: () => {}, notice })).toEqual({ removed: 0, already: false })
    expect(notice).not.toHaveBeenCalled()
    expect(read(join(home, '.env'))).toBe('OPENAI_API_KEY=x\n')
  })

  it('works on a machine with no engine home yet', async () => {
    fs.rmSync(home, { recursive: true, force: true })
    const { cron } = jobsFake({})
    expect(await cleanupChannels({ home, dataDir, cron, log: () => {} })).toEqual({ removed: 0, already: false })
    expect(fs.existsSync(home)).toBe(false)
  })

  it('logs counts only, never a value or a variable name', async () => {
    const lines: string[] = []
    const { cron } = jobsFake({ default: [{ id: 'a', deliver: 'telegram:12345' }] })
    await cleanupChannels({ home, dataDir, cron, log: (m) => lines.push(m) })
    expect(lines.length).toBeGreaterThan(0)
    const all = lines.join('\n')
    for (const bad of [TOKEN, 'xapp', 'TELEGRAM', 'multi', '12345', 'twsecret', 'ntsecret', 'wss:']) expect(all).not.toContain(bad)
  })
})

describe('raiseChannelsNotice', () => {
  const store = () => {
    const items: InboxItem[] = []
    return { items: () => items, upsertExternal: (i: InboxItem) => (items.push(i), true) }
  }

  it('raises one informational notice with the text in both languages', () => {
    const s = store()
    raiseChannelsNotice(s, 100)
    raiseChannelsNotice(s, 200)
    expect(s.items()).toHaveLength(1)
    const [item] = s.items()
    expect(item).toMatchObject({ key: CHANNELS_NOTICE_KEY, kind: 'notice', at: 100, titleKey: 'inbox.notice.channelsRemoved.title', summaryKey: 'inbox.notice.channelsRemoved.summary' })
    expect(item.title).toBe('Telegram and the other messaging channels have been removed from Nisso')
    // Older copies stay in the sync's history and the engine's backups for a while: the owner is told to revoke them too.
    expect(item.summary).toBe('You can reach your bots in the phone app. The stored bot tokens have been deleted. To be sure, also revoke the old bot tokens with the provider.')
    // The Hungarian one says the same, in three sentences (the old one had two).
    expect(tMain('inbox.notice.channelsRemoved.summary', { lng: 'hu' }).split('. ')).toHaveLength(3)
  })
})

describe('startChannelsCleanup', () => {
  function engineFake(mode: 'builtin' | 'external', status: EngineStatus) {
    let cb: ((s: EngineStatus) => void) | null = null
    const engine = {
      mode,
      home: () => home,
      status: () => status,
      statusDetail: () => null,
      on: (_ev: 'status', f: (s: EngineStatus) => void) => ((cb = f), () => (cb = null)),
      set: (s: EngineStatus) => {
        status = s
        cb?.(s)
      },
      listening: () => cb !== null
    }
    return engine
  }
  function httpFake(up: () => boolean) {
    const puts: { path: string; body: unknown; query: unknown }[] = []
    const http = {
      get: async <T>(_path: string, query?: Record<string, unknown>): Promise<T> => {
        if (!up()) throw new Error('down')
        return (query?.profile === 'default' ? [{ id: 'a b', profile: 'default', deliver: 'telegram' }] : []) as T
      },
      send: async <T>(_m: string, path: string, body?: unknown, query?: unknown): Promise<T> => {
        puts.push({ path, body, query })
        return undefined as T
      }
    }
    return { http: http as never, puts }
  }
  const inbox = () => {
    const items: InboxItem[] = []
    return { items: () => items, upsertExternal: (i: InboxItem) => (items.push(i), true) }
  }

  it('does the file steps before it returns, the jobs once the engine is up, and tells once', async () => {
    let up = false
    const engine = engineFake('builtin', 'starting')
    const { http, puts } = httpFake(() => up)
    const box = inbox()
    const run = startChannelsCleanup({ engine: engine as never, dataDir, http, inbox: box, log: () => {}, retryMs: 3_600_000 })
    expect(read(join(home, '.env'))).toBe(KEPT_ENV)
    await run.settled
    expect(puts).toEqual([])
    expect(box.items().map((i) => i.key)).toEqual([CHANNELS_NOTICE_KEY])
    expect(channelsCleanupPending(dataDir)).toBe(true)
    up = true
    engine.set('running')
    await vi.waitFor(() => expect(channelsCleanupPending(dataDir)).toBe(false))
    expect(puts).toEqual([{ path: '/api/cron/jobs/a%20b', body: { updates: { deliver: 'local' } }, query: { profile: 'default' } }])
    expect(box.items()).toHaveLength(1)
    expect(engine.listening()).toBe(false)
  })

  it('leaves an external engine alone', async () => {
    const { http, puts } = httpFake(() => true)
    const run = startChannelsCleanup({ engine: engineFake('external', 'running') as never, dataDir, http, inbox: inbox(), log: () => {} })
    await run.settled
    expect(read(join(home, '.env'))).toBe(ENV)
    expect(puts).toEqual([])
    expect(fs.existsSync(join(dataDir, CHANNELS_MARKER))).toBe(false)
  })

  it('an engine already up gets its jobs done at once', async () => {
    const { http, puts } = httpFake(() => true)
    const run = startChannelsCleanup({ engine: engineFake('builtin', 'running') as never, dataDir, http, inbox: inbox(), log: () => {} })
    await run.settled
    expect(puts).toHaveLength(1)
    expect(channelsCleanupPending(dataDir)).toBe(false)
  })
})

describe('a config.yaml that cannot be read (review M6)', () => {
  it('is not marked done: the next run (the next gateway start) tries again and cleans it once it is readable', async () => {
    write(join(home, 'config.yaml'), 'platforms:\n  telegram: [unclosed\n')
    const log: string[] = []
    await cleanupChannels({ home, dataDir, cron: null, log: (m) => log.push(m) })
    const marker = JSON.parse(read(join(dataDir, CHANNELS_MARKER)))
    expect(marker.done).not.toContain('config')
    expect(log.join('\n')).toMatch(/1 config file\(s\) could not be read/)
    expect(channelsCleanupPending(dataDir)).toBe(true)
    write(join(home, 'config.yaml'), 'platforms:\n  telegram:\n    enabled: true\nkeep: 1\n')
    await cleanupChannels({ home, dataDir, cron: null, log: () => undefined })
    expect(read(join(home, 'config.yaml'))).not.toContain('telegram')
    expect(JSON.parse(read(join(dataDir, CHANNELS_MARKER))).done).toContain('config')
  })
})
