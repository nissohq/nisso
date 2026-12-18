// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { APP_TOOL_NAMES, registerAppTools, type AppToolsService } from './app-tools'

function fake() {
  return {
    publishApp: vi.fn(async (_p: string, i: { title: string }) => ({ slug: 'a', title: i.title, version: 1, url: 'http://127.0.0.1:9782/apps/a/' })),
    listApps: vi.fn(() => [{ slug: 'a', title: 'A', version: 1, url: 'u', updated_at: 'x' }]),
    unpublishApp: vi.fn(async () => undefined)
  } satisfies AppToolsService
}
async function connect(apps: AppToolsService, profile = 'seo') {
  const server = new McpServer({ name: 't', version: '1' })
  registerAppTools(server, apps, profile)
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

describe('app tools', () => {
  it('lists exactly the three tools, with the ask-first and no-secrets rule in publish_app', async () => {
    const { client } = await connect(fake())
    const tools = (await client.listTools()).tools
    expect(tools.map((t) => t.name).sort()).toEqual([...APP_TOOL_NAMES].sort())
    const d = tools.find((t) => t.name === 'publish_app')!.description!
    expect(d).toMatch(/First ask Anna \(ask_owner\)/)
    expect(d).toMatch(/NEVER publish a secret/)
    expect(d).toMatch(/25 MB/)
  })

  it('publish_app passes the PROFILE of the url, never one from the arguments', async () => {
    const apps = fake()
    const { call } = await connect(apps, 'seo')
    const r = await call('publish_app', { path: 'site', title: ' Report ', slug: 'report', note: 'n', profile: 'dev' })
    expect(r.isError).toBe(false)
    expect(apps.publishApp).toHaveBeenCalledWith('seo', { path: 'site', title: 'Report', slug: 'report', note: 'n' })
    expect(JSON.parse(r.text)).toMatchObject({ slug: 'a', version: 1, url: 'http://127.0.0.1:9782/apps/a/' })
  })

  it('publish_app passes the port of the live data on, and says how the page reaches it', async () => {
    const apps = fake()
    const { client, call } = await connect(apps)
    await call('publish_app', { path: 'x', title: 'y', service_port: 8787 })
    expect(apps.publishApp).toHaveBeenCalledWith('seo', { path: 'x', title: 'y', slug: undefined, note: undefined, service: 8787 })
    expect((await call('publish_app', { path: 'x', title: 'y', service_port: '8787' })).isError).toBe(true)
    expect(JSON.stringify((await client.listTools()).tools.find((t) => t.name === 'publish_app'))).toContain('_live/')
  })

  it('publish_app: missing path/title are refused in English; store errors pass through', async () => {
    const apps = fake()
    const { call } = await connect(apps)
    expect((await call('publish_app', { title: 'x' })).text).toMatch(/folder path/)
    expect((await call('publish_app', { path: 'x' })).text).toMatch(/title cannot be empty/)
    apps.publishApp.mockRejectedValueOnce(new Error('The folder must contain an index.html.'))
    const r = await call('publish_app', { path: 'x', title: 'y' })
    expect(r.isError).toBe(true)
    expect(r.text).toBe('The folder must contain an index.html.')
  })

  it('list_apps and unpublish_app use the profile of the url', async () => {
    const apps = fake()
    const { call } = await connect(apps, 'dev')
    await call('list_apps', { profile: 'seo' })
    expect(apps.listApps).toHaveBeenCalledWith('dev')
    await call('unpublish_app', { slug: 'a' })
    expect(apps.unpublishApp).toHaveBeenCalledWith('dev', 'a')
    expect((await call('unpublish_app', {})).isError).toBe(true)
  })
})
