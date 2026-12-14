// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { APP_NAMES } from '../../../shared/coexist'
import { readLendable, secretsOf, type LocalServer } from './mcp-config'

let home: string
beforeEach(() => {
  home = fs.mkdtempSync(join(os.tmpdir(), 'nisso-guest-mcp-'))
})
afterEach(() => fs.rmSync(home, { recursive: true, force: true }))

const write = (config: string, env = ''): void => {
  fs.writeFileSync(join(home, 'config.yaml'), config)
  fs.writeFileSync(join(home, '.env'), env)
}

describe('readLendable', () => {
  it('lends stdio and Streamable HTTP entries, with ${VAR} from .env', () => {
    write(
      `mcp_servers:
  files:
    command: npx
    args: ["-y", "server-files", "\${ROOT}"]
    env: { API_KEY: "\${FILES_KEY}", MODE: plain }
    cwd: /tmp
  web:
    url: https://example.com/mcp?key=\${WEB_KEY}
    headers: { Authorization: "Bearer \${WEB_TOKEN}" }
`,
      'FILES_KEY=files-secret-1\nWEB_KEY=web-key-22\nWEB_TOKEN="tok-333-abc"\nROOT=/Users/me/notes\n'
    )
    const { servers, refused } = readLendable(home)
    expect(refused).toEqual([])
    expect(servers).toEqual<LocalServer[]>([
      {
        name: 'files',
        launch: { kind: 'stdio', command: 'npx', args: ['-y', 'server-files', '/Users/me/notes'], env: { API_KEY: 'files-secret-1', MODE: 'plain' }, cwd: '/tmp' },
        vars: ['/Users/me/notes', 'files-secret-1'],
        tools: null
      },
      { name: 'web', launch: { kind: 'http', url: 'https://example.com/mcp?key=web-key-22', headers: { Authorization: 'Bearer tok-333-abc' } }, vars: ['web-key-22', 'tok-333-abc'], tools: null }
    ])
  })

  it('a variable is a secret wherever it lands: a short argument, the cwd, the command', () => {
    write('mcp_servers:\n  s: { command: "${BIN}", args: ["${K}"], cwd: "${DIR}" }\n', 'BIN=/opt/secret-bin\nK=abcd\nDIR=/srv/hidden-dir\n')
    const [s] = readLendable(home).servers
    expect(secretsOf(s)).toEqual(expect.arrayContaining(['/opt/secret-bin', 'abcd', '/srv/hidden-dir']))
  })

  it('reads the entry tool filter as the engine does: include wins, include: [] is nothing', () => {
    write(`mcp_servers:
  a: { command: run, tools: { include: [x, w], exclude: [x] } }
  b: { command: run, tools: { exclude: z } }
  c: { command: run, tools: { include: [] } }
  d: { command: run, tools: { resources: false } }
  e: { command: run, tools: { include: one } }
`)
    expect(readLendable(home).servers.map((s) => s.tools)).toEqual([
      { include: ['x', 'w'], exclude: ['x'] },
      { include: null, exclude: ['z'] },
      { include: [], exclude: [] },
      null,
      { include: ['one'], exclude: [] }
    ])
  })

  it('refuses what it cannot lend, and why; leaves out what is off', () => {
    write(
      `mcp_servers:
  a1: { url: https://x.example/mcp, auth: oauth }
  a2: { url: https://x.example/mcp, oauth: { client_id: c } }
  s1: { url: https://x.example/sse, transport: sse }
  v1: { command: run, env: { K: "\${MISSING}" } }
  v2: { url: "https://x.example/\${EMPTY}" }
  ${APP_NAMES.appMcp}: { url: http://127.0.0.1:9/x }
  hidden: { url: "http://127.0.0.1:9/mcp/${'ab'.repeat(32)}" }
  viaenv: { url: "\${APPURL}" }
  off1: { command: run, enabled: false }
  off2: { command: run, disabled: true }
  "bad name": { command: run }
  neither: { cwd: /tmp }
  ok: { command: run }
`,
      `EMPTY=\nAPPURL=http://127.0.0.1:9/mcp/${'cd'.repeat(32)}\n`
    )
    const { servers, refused } = readLendable(home)
    expect(servers.map((s) => s.name)).toEqual(['ok'])
    expect(refused).toEqual([
      { name: 'a1', why: 'oauth' },
      { name: 'a2', why: 'oauth' },
      { name: 's1', why: 'sse' },
      { name: 'v1', why: 'variable' },
      { name: 'v2', why: 'variable' },
      { name: APP_NAMES.appMcp, why: 'app' },
      { name: 'hidden', why: 'app' },
      { name: 'viaenv', why: 'app' },
      { name: 'bad name', why: 'broken' },
      { name: 'neither', why: 'broken' }
    ])
  })

  it('a broken YAML: every server it names is broken, and it does not throw', () => {
    write('mcp_servers:\n  one:\n    command: run\n  two: { url: [unclosed\n')
    const { servers, refused } = readLendable(home)
    expect(servers).toEqual([])
    expect(refused).toEqual([
      { name: 'one', why: 'broken' },
      { name: 'two', why: 'broken' }
    ])
  })

  it('no config, or no servers: nothing', () => {
    expect(readLendable(home)).toEqual({ servers: [], refused: [] })
    write('model: { default: x }\n')
    expect(readLendable(home)).toEqual({ servers: [], refused: [] })
  })

  it('never writes to the config', () => {
    write('mcp_servers:\n  ok: { command: run }\n', 'A=b\n')
    const before = fs.statSync(join(home, 'config.yaml')).mtimeMs
    readLendable(home)
    expect(fs.statSync(join(home, 'config.yaml')).mtimeMs).toBe(before)
    expect(fs.readdirSync(home).sort()).toEqual(['.env', 'config.yaml'])
  })
})

describe('secretsOf', () => {
  it('env and header values, a URL user info and query, long arguments', () => {
    expect(
      secretsOf({ name: 'f', launch: { kind: 'stdio', command: 'node', args: ['-y', 'a-long-argument', '/Users/me/x'], env: { K: 'key-value-1', N: '1' }, cwd: null } }).sort()
    ).toEqual(['/Users/me/x', 'a-long-argument', 'key-value-1'].sort())
    const http = secretsOf({ name: 'w', launch: { kind: 'http', url: 'https://user:pa%24ss@x.example/mcp?key=abc12345&b=zz', headers: { Authorization: 'Bearer tok-0123456' } } })
    for (const s of ['Bearer tok-0123456', 'tok-0123456', 'user', 'pa$ss', 'pa%24ss', 'key=abc12345&b=zz', 'abc12345']) expect(http).toContain(s)
    expect(http).not.toContain('x.example')
    // The Basic header the runner makes of the user info.
    const basic = Buffer.from('user:pa$ss').toString('base64')
    expect(http).toContain(basic)
    expect(http).toContain(`Basic ${basic}`)
  })

  it('a long segment of the URL path is a secret; a short one is not', () => {
    const s = secretsOf({ name: 'w', launch: { kind: 'http', url: 'https://x.example/mcp/0123456789abcdef0123/sse', headers: {} } })
    expect(s).toContain('0123456789abcdef0123')
    expect(s).not.toContain('mcp')
  })
})
