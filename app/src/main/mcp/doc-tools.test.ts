// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { DOC_TOOL_NAMES, expandHome, registerDocTools, type DocToolsService } from './doc-tools'
import { createDocsService, type DocsService } from '../docs/service'

let base: string
let home: string
let svc: DocsService

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'nisso-doctools-'))
  home = join(base, 'home')
  await mkdir(join(home, 'Documents', 'Nisso'), { recursive: true })
  await writeFile(join(home, 'Documents', 'Nisso', 'plan.md'), '# Plan\n')
  svc = createDocsService({ home, dataDir: join(base, 'data'), places: async () => [{ label: 'Nisso documents', path: join(home, 'Documents', 'Nisso') }], trash: async () => undefined })
})
afterEach(async () => {
  svc.stop()
  await rm(base, { recursive: true, force: true })
})

async function connect(docs: DocToolsService, profile = 'nim') {
  const server = new McpServer({ name: 't', version: '1' })
  registerDocTools(server, docs, profile, home)
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  const client = new Client({ name: 'c', version: '1' })
  await client.connect(b)
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] }
    return { isError: r.isError === true, text: r.content[0].text }
  }
  return { client, call }
}

describe('doc tools', () => {
  it('lists doc_write and doc_append', async () => {
    const { client } = await connect(svc)
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([...DOC_TOOL_NAMES].sort())
  })

  it('doc_write writes as the url profile (not one from the arguments) and records it in the history', async () => {
    const { call } = await connect(svc, 'nim')
    const r = await call('doc_write', { path: '~/Documents/Nisso/plan.md', content: '# Plan\n\nNeo\n', note: 'Callout', profile: 'mira' })
    expect(r.isError).toBe(false)
    const p = join(home, 'Documents', 'Nisso', 'plan.md')
    expect(await readFile(p, 'utf8')).toBe('# Plan\n\nNeo\n')
    expect((await svc.versions(p))[0]).toMatchObject({ author: 'nim', summary: 'Callout' })
  })

  it('doc_append appends a paragraph', async () => {
    const { call } = await connect(svc)
    await call('doc_append', { path: join(home, 'Documents', 'Nisso', 'plan.md'), text: 'New paragraph' })
    expect(await readFile(join(home, 'Documents', 'Nisso', 'plan.md'), 'utf8')).toBe('# Plan\n\nNew paragraph')
  })

  it('refuses outside the roots, non-md, relative paths, with the service messages (UI language) and English tool messages', async () => {
    const { call } = await connect(svc)
    expect((await call('doc_write', { path: '/etc/hosts.md', content: 'x' })).text).toMatch(/outside Documents/)
    expect((await call('doc_write', { path: '~/Documents/Nisso/a.txt', content: 'x' })).text).toMatch(/\.md/)
    expect((await call('doc_write', { path: 'plan.md', content: 'x' })).text).toMatch(/Invalid/)
    expect((await call('doc_write', { content: 'x' })).text).toMatch(/path \(path\) is missing/)
  })

  it('expandHome', () => {
    expect(expandHome('~/a.md', '/h')).toBe('/h/a.md')
    expect(expandHome('/x/a.md', '/h')).toBe('/x/a.md')
  })

  it('a failing service passes its message through', async () => {
    const docs = { botWrite: vi.fn(async () => { throw new Error('Could not write.') }), botAppend: vi.fn() } as unknown as DocToolsService
    const { call } = await connect(docs)
    expect((await call('doc_write', { path: '/a.md', content: 'x' })).text).toBe('Could not write.')
  })
})
