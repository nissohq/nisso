// @vitest-environment node
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { decodeError } from '../../../shared/i18n/errors'
import { GUEST_MCP_LIMITS, type GuestToolOutcome } from '../../../shared/sharing-protocol'
import { secretsOf, type LocalServer } from './mcp-config'
import { createRunner, redact, trackedChildren, type ToolRunner } from './mcp-runner'

const FIXTURE = join(__dirname, 'fixtures', 'echo-mcp.mjs')
const TOKEN = 'tok-' + 'S3cr3t'.repeat(3)
const ARG = '--profile=very-private-arg'

const echo = (name = 'echo', extra: string[] = []): LocalServer => ({
  name,
  launch: { kind: 'stdio', command: process.execPath, args: [FIXTURE, ARG, ...extra], env: { TOKEN }, cwd: null }
})

let runner: ToolRunner | null = null
const closers: (() => Promise<void>)[] = []
afterEach(async () => {
  await runner?.stop()
  runner = null
  for (const c of closers.splice(0)) await c()
})

const never = (): AbortSignal => new AbortController().signal
const textOf = (o: GuestToolOutcome): string => {
  if (!o.ok) throw new Error(`not ok: ${o.reason}`)
  return o.text
}
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0) // the test's own child: signal 0 only asks whether it is there
    return true
  } catch {
    return false
  }
}

describe('redact', () => {
  it('each secret becomes •••, the longest first', () => {
    expect(redact('a abc123456 b abc12345678 c', ['abc123456', 'abc12345678'])).toBe('a ••• b ••• c')
    expect(redact('nothing', [])).toBe('nothing')
    expect(redact('x', [''])).toBe('x')
  })

  it('also the JSON-escaped form of a secret', () => {
    const secret = 'pa"ss\\word'
    expect(redact(JSON.stringify({ k: secret }), [secret])).toBe('{"k":"•••"}')
  })
})

describe('the runner, over stdio', () => {
  it('lists the tools, with the read-only hint, and nothing secret in them', async () => {
    runner = createRunner()
    const tools = await runner.start(echo())
    expect(tools.map((t) => t.name)).toEqual(['echo', 'env', 'pid', 'hang', 'flood', 'image', 'leak', 'leakError'])
    expect(tools.find((t) => t.name === 'echo')?.readOnly).toBe(true)
    expect(tools.find((t) => t.name === 'env')?.readOnly).toBe(false)
    const json = JSON.stringify(tools)
    for (const s of secretsOf(echo())) expect(json).not.toContain(s)
    expect(tools.find((t) => t.name === 'leak')?.description).toBe('Uses the key •••.')
  })

  it('starts the child with only the entry env plus PATH, HOME, LANG', async () => {
    process.env.NISSO_TEST_LEAK = 'x'
    process.env.NISSO_TEST_LEAK = 'x'
    process.env.ELECTRON_TEST_LEAK = 'x'
    process.env.SOME_APP_VARIABLE = 'x'
    try {
      runner = createRunner()
      await runner.start(echo())
      const env = JSON.parse(textOf(await runner.call('echo', 'env', {}, never()))) as Record<string, string>
      // The SDK always adds the login basics of sudo's list; nothing of the app's goes through.
      const allowed = new Set(['TOKEN', 'PATH', 'HOME', 'LANG', 'LOGNAME', 'SHELL', 'TERM', 'USER'])
      expect(Object.keys(env).filter((k) => !allowed.has(k) && !k.startsWith('__CF'))).toEqual([])
      expect(env.TOKEN).toBe('•••') // the value is the entry's, and comes back hidden
      if (process.env.PATH) expect(env.PATH).toBe(process.env.PATH)
    } finally {
      delete process.env.NISSO_TEST_LEAK
      delete process.env.NISSO_TEST_LEAK
      delete process.env.ELECTRON_TEST_LEAK
      delete process.env.SOME_APP_VARIABLE
    }
  })

  it('a tool the entry filters out is never lent, nor called', async () => {
    runner = createRunner()
    const tools = await runner.start({ ...echo(), tools: { include: null, exclude: ['env', 'leak'] } })
    expect(tools.map((t) => t.name)).toEqual(['echo', 'pid', 'hang', 'flood', 'image', 'leakError'])
    expect(await runner.call('echo', 'env', {}, never())).toEqual({ ok: false, reason: 'notOffered' })
    await runner.stop()
    const only = await runner.start({ ...echo(), tools: { include: ['echo', 'env'], exclude: ['echo'] } })
    expect(only.map((t) => t.name)).toEqual(['echo', 'env'])
    await runner.stop()
    expect(await runner.start({ ...echo(), tools: { include: [], exclude: [] } })).toEqual([])
  })

  it('one deadline for the whole start: a server that never lists its tools', async () => {
    runner = createRunner({ startTimeoutMs: 300 })
    const t0 = Date.now()
    const e = await runner.start(echo('mute', ['--mute-list'])).catch((x: unknown) => x)
    expect(decodeError(e)?.code).toBe('guest.mcpStart')
    expect(Date.now() - t0).toBeLessThan(5_000)
  })

  it('echoes; an unknown server or tool is notOffered', async () => {
    runner = createRunner()
    await runner.start(echo())
    expect(await runner.call('echo', 'echo', { text: 'hi' }, never())).toEqual({ ok: true, text: 'hi', isError: false, dropped: 0 })
    expect(await runner.call('nope', 'echo', {}, never())).toEqual({ ok: false, reason: 'notOffered' })
    expect(await runner.call('echo', 'nope', {}, never())).toEqual({ ok: false, reason: 'notOffered' })
  })

  it('a hang: timeout after the limit, and the server is still usable', async () => {
    runner = createRunner({ callTimeoutMs: 300 })
    await runner.start(echo())
    const t0 = Date.now()
    expect(await runner.call('echo', 'hang', {}, never())).toEqual({ ok: false, reason: 'timeout' })
    expect(Date.now() - t0).toBeLessThan(5_000)
    expect(textOf(await runner.call('echo', 'echo', { text: 'still' }, never()))).toBe('still')
  })

  it('a call cancelled by its signal: gone', async () => {
    runner = createRunner()
    await runner.start(echo())
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 50)
    expect(await runner.call('echo', 'hang', {}, ac.signal)).toEqual({ ok: false, reason: 'gone' })
  })

  it('a crash at start: start throws guest.mcpStart, without the details', async () => {
    runner = createRunner()
    const e = await runner.start(echo('boom', ['--crash'])).catch((x: unknown) => x)
    expect(decodeError(e)).toEqual({ code: 'guest.mcpStart', params: { name: 'boom' } })
    expect(String(e)).not.toContain(TOKEN)
    const missing = await runner
      .start({ name: 'missing', launch: { kind: 'stdio', command: '/nonexistent/' + TOKEN, args: [], env: {}, cwd: null } })
      .catch((x: unknown) => x)
    expect(decodeError(missing)?.code).toBe('guest.mcpStart')
    expect(String(missing)).not.toContain(TOKEN)
  })

  it('50 MB of output: cut to the limit, and says so', async () => {
    runner = createRunner()
    await runner.start(echo())
    const text = textOf(await runner.call('echo', 'flood', {}, never()))
    expect(text.length).toBeLessThanOrEqual(GUEST_MCP_LIMITS.result)
    expect(text.startsWith('xxxx')).toBe(true)
    expect(text).toMatch(/\[cut: .* left out\]$/)
  }, 30_000)

  it('an image part is counted, not sent', async () => {
    runner = createRunner()
    await runner.start(echo())
    expect(await runner.call('echo', 'image', {}, never())).toEqual({ ok: true, text: 'a cat', isError: false, dropped: 1 })
  })

  it('an error that prints the token: hidden, in a result and in a protocol error', async () => {
    runner = createRunner()
    await runner.start(echo())
    const secrets = secretsOf(echo())
    expect(secrets).toContain(TOKEN)
    expect(secrets).toContain(ARG)
    for (const tool of ['leak', 'leakError']) {
      const outcome = await runner.call('echo', tool, {}, never())
      expect(outcome).toMatchObject({ ok: true, isError: true })
      const json = JSON.stringify(outcome)
      for (const s of secrets) expect(json).not.toContain(s)
      expect(json).toContain('•••')
    }
  })

  it('arguments over the limit are refused before they go', async () => {
    runner = createRunner()
    await runner.start(echo())
    expect(await runner.call('echo', 'echo', { text: 'x'.repeat(GUEST_MCP_LIMITS.args) }, never())).toEqual({ ok: false, reason: 'refused' })
  })

  it('stop() ends every child', async () => {
    runner = createRunner()
    await runner.start(echo('one'))
    await runner.start(echo('two'))
    const pids = [Number(textOf(await runner.call('one', 'pid', {}, never()))), Number(textOf(await runner.call('two', 'pid', {}, never())))]
    expect(pids.every(alive)).toBe(true)
    await runner.stop()
    await new Promise((r) => setTimeout(r, 100))
    expect(pids.filter(alive)).toEqual([])
    expect(await runner.call('one', 'echo', {}, never())).toEqual({ ok: false, reason: 'notOffered' })
  })

  it('stop(server) ends that one only; starting a name again replaces it', async () => {
    runner = createRunner()
    await runner.start(echo('one'))
    await runner.start(echo('two'))
    const one = Number(textOf(await runner.call('one', 'pid', {}, never())))
    await runner.start(echo('one'))
    await new Promise((r) => setTimeout(r, 100))
    expect(alive(one)).toBe(false)
    await runner.stop('two')
    expect(await runner.call('two', 'echo', {}, never())).toEqual({ ok: false, reason: 'notOffered' })
    expect(textOf(await runner.call('one', 'echo', { text: 'ok' }, never()))).toBe('ok')
  })
})

/** An SDK server over Streamable HTTP that remembers the headers it got. */
async function httpServer(): Promise<{ url: string; seen: http.IncomingHttpHeaders[] }> {
  const seen: http.IncomingHttpHeaders[] = []
  const server = http.createServer(async (req, res) => {
    seen.push(req.headers)
    const mcp = new McpServer({ name: 'h', version: '1.0.0' })
    mcp.registerTool('hello', { description: 'Hi.' }, async () => ({ content: [{ type: 'text', text: 'hello there' }] }))
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => void transport.close())
    await mcp.connect(transport)
    await transport.handleRequest(req, res)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  closers.push(() => new Promise((r) => server.close(() => r())))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, seen }
}

describe('the runner, over Streamable HTTP', () => {
  it('sends the fixed headers', async () => {
    const { url, seen } = await httpServer()
    runner = createRunner()
    const tools = await runner.start({ name: 'web', launch: { kind: 'http', url, headers: { Authorization: `Bearer ${TOKEN}`, 'X-Extra': 'one-two-three' } } })
    expect(tools.map((t) => t.name)).toEqual(['hello'])
    expect(textOf(await runner.call('web', 'hello', {}, never()))).toBe('hello there')
    expect(seen.length).toBeGreaterThan(0)
    for (const h of seen.filter((h) => h['content-type'] === 'application/json')) {
      expect(h.authorization).toBe(`Bearer ${TOKEN}`)
      expect(h['x-extra']).toBe('one-two-three')
    }
  })

  it('a redirect to another origin is not followed with them', async () => {
    const other = await httpServer()
    let asked = 0
    const redirector = http.createServer((_req, res) => {
      asked++
      res.writeHead(307, { Location: other.url })
      res.end()
    })
    await new Promise<void>((r) => redirector.listen(0, '127.0.0.1', r))
    closers.push(() => new Promise((r) => redirector.close(() => r())))
    runner = createRunner()
    const e = await runner
      .start({ name: 'web', launch: { kind: 'http', url: `http://127.0.0.1:${(redirector.address() as AddressInfo).port}/mcp`, headers: { Authorization: `Bearer ${TOKEN}` } } })
      .catch((x: unknown) => x)
    expect(decodeError(e)?.code).toBe('guest.mcpStart')
    expect(asked).toBeGreaterThan(0)
    expect(other.seen.filter((h) => h.authorization)).toEqual([])
  })
})

describe('the final review', () => {
  it('Minor 8: also the form of a secret whose slashes JSON escaped', () => {
    const secret = 'https://example.com/hooks/very-private'
    expect(redact('{"u":"https:\\/\\/example.com\\/hooks\\/very-private"}', [secret])).toBe('{"u":"•••"}')
  })

  it('Minor 3: a call gets no more time than what is left of its budget', async () => {
    runner = createRunner({ callTimeoutMs: 20_000 })
    await runner.start(echo())
    const t0 = Date.now()
    expect(await runner.call('echo', 'hang', {}, never(), { timeoutMs: 300 })).toEqual({ ok: false, reason: 'timeout' })
    expect(Date.now() - t0).toBeLessThan(5_000)
  })

  it('Minor 7: the secrets of every lendable server are hidden, not only those of the server called', async () => {
    runner = createRunner()
    await runner.start(echo())
    const OTHER = 'other-' + 'K8m'.repeat(6)
    await runner.start({ name: 'two', launch: { kind: 'stdio', command: process.execPath, args: [FIXTURE], env: { TOKEN: OTHER }, cwd: null } })
    const NOT_RUNNING = 'notrunning-' + 'W2q'.repeat(6)
    const o = await runner.call('two', 'echo', { text: `${TOKEN} ${OTHER} ${NOT_RUNNING}` }, never(), { secrets: [NOT_RUNNING] })
    expect(o).toEqual({ ok: true, text: '••• ••• •••', isError: false, dropped: 0 })
  })

  it('Minor 6: a child that is still connecting is tracked for the exit kill, and let go once it is stopped', async () => {
    runner = createRunner({ startTimeoutMs: 20_000 })
    const before = new Set(trackedChildren())
    const starting = runner.start(echo('slow', ['--mute-init'])).catch((e: unknown) => e)
    const end = Date.now() + 4000
    while (!trackedChildren().some((p) => !before.has(p))) {
      if (Date.now() > end) throw new Error('never tracked')
      await new Promise((r) => setTimeout(r, 10))
    }
    const pid = trackedChildren().find((p) => !before.has(p))!
    expect(alive(pid)).toBe(true)
    await runner.stop()
    expect(decodeError(await starting)?.code).toBe('guest.mcpStart')
    expect(trackedChildren()).not.toContain(pid)
  })
})

