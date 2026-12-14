// @vitest-environment node
// End-to-end over the mock engine (scripts/mock-engine): real EngineHttp + EngineAdmin.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
// @ts-expect-error untyped .mjs dev script
import { startMock } from '../../../scripts/mock-engine/server.mjs'
import type { AuthManager } from '../engine-api/auth'
import { EngineHttp } from '../engine-api/http'
import { AdminError, createAdmin } from './admin'

let mock: { url: string; close(): void }
let admin: ReturnType<typeof createAdmin>
beforeAll(async () => {
  mock = await startMock({ port: 0, chatStepMs: 1 })
  const auth = { getAccessToken: async () => 'test', forceRefresh: async () => {}, signOut: () => {} } as unknown as AuthManager
  admin = createAdmin(new EngineHttp(mock.url, auth))
})
afterAll(() => mock.close())

describe('EngineAdmin over the mock', () => {
  it('skills, mcp (plugin 409), memory edit/delete and the expensive model confirm', async () => {
    const skills = await admin.skills()
    expect(skills.find((s) => s.name === 'git-workflow')?.enabled).toBe(false)
    await admin.setSkillEnabled('git-workflow', true)
    expect((await admin.skills()).find((s) => s.name === 'git-workflow')?.enabled).toBe(true)
    const loaded = (await admin.skillContent('web-research')).content
    const v2 = loaded.replace('# Web research with sources', '# Research v2')
    await admin.saveSkillContent('web-research', v2, 'default', loaded)
    expect((await admin.skillContent('web-research')).content).toBe(v2)
    // The editor still holds `loaded`: saving again is a conflict, nothing is overwritten.
    const conflict = await admin.saveSkillContent('web-research', '---\nname: web-research\n---\nx', 'default', loaded).catch((x) => x)
    expect(conflict.code).toBe('conflict')
    expect((await admin.skillContent('web-research')).content).toBe(v2)
    // The mock validates frontmatter like the real skill editor path.
    const fm = await admin.saveSkillContent('web-research', '# no frontmatter', 'default', v2).catch((x) => x)
    expect(fm.code).toBe('http')

    const servers = await admin.mcpServers()
    expect(servers.map((s) => s.name)).toEqual(['github', 'kanban', 'notion'])
    expect(servers.find((s) => s.name === 'notion')?.tools).toEqual({ include: ['search', 'fetch'], exclude: [] })
    expect(servers.find((s) => s.name === 'github')?.tools).toEqual({ include: null, exclude: ['delete_repository'] })
    const e = await admin.setMcpEnabled('kanban', false).catch((x) => x)
    expect(e).toBeInstanceOf(AdminError)
    expect(e.code).toBe('plugin')
    await admin.setMcpEnabled('notion', true)
    expect((await admin.mcpServers()).find((s) => s.name === 'notion')?.enabled).toBe(true)

    const mem = await admin.memoryEntries()
    expect(mem.length).toBe(5)
    expect(mem.every((m) => m.id.startsWith('memory:'))).toBe(true)
    expect((await admin.memoryEntry(mem[0].id)).content).toContain('in English')
    await admin.saveMemory(mem[0].id, 'Informal, in English.')
    const after = await admin.memoryEntries()
    expect(after[0].label).toBe('Informal, in English.')
    await admin.deleteMemory(after[1].id)
    expect(await admin.memoryEntries()).toHaveLength(4)
    // Ids resolve by fingerprint: a later entry's pre-delete id still works.
    expect((await admin.memoryEntry(after[3].id)).content).toContain('Lisbon')
    // Only the edited entry's own old id is stale: a 400 becomes AdminError http.
    const stale = await admin.saveMemory(mem[0].id, 'x').catch((x) => x)
    expect(stale).toBeInstanceOf(AdminError)
    expect(stale.code).toBe('http')
    expect(stale.message).toContain('stale')

    expect((await admin.modelInfo()).model).toBe('claude-opus-5-5')
    expect((await admin.modelOptions()).providers[0]).toMatchObject({ slug: 'anthropic', isCurrent: true })
    const ask = await admin.setModel('anthropic', 'claude-opus-5-5-max')
    expect(ask).toMatchObject({ confirmRequired: true, message: expect.stringContaining('five times more') })
    expect((await admin.modelInfo()).model).toBe('claude-opus-5-5')
    expect(await admin.setModel('anthropic', 'claude-opus-5-5-max', true)).toEqual({ ok: true })
    expect((await admin.modelInfo()).model).toBe('claude-opus-5-5-max')

    expect((await admin.profiles()).find((p) => p.isDefault)?.displayName).toBe('Nisso')
    const nf = await admin.skills('missing').catch((x) => x)
    expect(nf).toBeInstanceOf(AdminError)
    expect(nf.code).toBe('notfound')
  })

  it('recentArtifactsSource returns interactive sessions with chronological rows', async () => {
    const out = await admin.recentArtifactsSource()
    expect(out.length).toBeGreaterThan(0)
    expect(out.length).toBeLessThanOrEqual(10)
    for (const { session, rows } of out) {
      expect(session.profile).toBe('default')
      const ids = rows.map((r) => r.id)
      expect(ids).toEqual([...ids].sort((a, b) => a - b))
    }
  })
})
