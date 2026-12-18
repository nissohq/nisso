// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import type { CreateBotInput, CreateBotResult } from '../../shared/bots'
import { createI18n } from '../../shared/i18n'
import { TEAM_TEMPLATES } from '../../shared/team-templates'
import { createTeam, type TeamDeps } from './team'

function fakeTeam(o: { existing?: string[]; failIds?: string[] } = {}) {
  const inputs: CreateBotInput[] = []
  const deps: TeamDeps = {
    existing: vi.fn(async () => [...(o.existing ?? ['default']), ...inputs.map((i) => i.id)]),
    createBot: vi.fn(async (input: CreateBotInput): Promise<CreateBotResult> => {
      inputs.push(input)
      if (o.failIds?.includes(input.id)) return { id: input.id, created: false, steps: [], warnings: ['profile: boom'] }
      return { id: input.id, created: true, steps: [], warnings: [] }
    })
  }
  return { deps, inputs }
}

describe('createTeam', () => {
  it('creates the selected templates in order with filled SOULs', async () => {
    const { deps, inputs } = fakeTeam()
    const r = await createTeam(deps, ['writer', 'developer'], 'Anna')
    expect(r.failed).toEqual([])
    expect(inputs.map((i) => i.displayName)).toEqual(['Writer', 'Dev'])
    expect(r.created).toEqual([{ id: 'writer', profile: 'writer' }, { id: 'developer', profile: 'dev' }])
    for (const i of inputs) {
      expect(i.source).toEqual({ kind: 'empty' })
      expect(i.soul).toContain('Anna')
      expect(i.soul).toContain('Respond to Anna in the language Anna writes in.')
      expect(i.soul).not.toMatch(/\{(name|owner)\}/)
      expect(i).toMatchObject({ model: null, appMcp: true, telegram: null, routine: null, shareKeys: true, avatar: expect.stringMatching(/^data:image\/png;base64,/) })
    }
    expect(inputs[1].toolsets).toEqual(TEAM_TEMPLATES.find((t) => t.id === 'developer')!.toolsets)
  })

  it('a taken name gets a number', async () => {
    const { deps, inputs } = fakeTeam({ existing: ['default', 'dev'] })
    const r = await createTeam(deps, ['developer'], 'Ann')
    expect(inputs[0].id).toBe('dev-2')
    expect(inputs[0].displayName).toBe('Dev 2')
    expect(r.created).toEqual([{ id: 'developer', profile: 'dev-2' }])
  })

  it('one failure does not stop the rest', async () => {
    const { deps, inputs } = fakeTeam({ failIds: ['dev'] })
    ;(deps.createBot as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      throw new Error('network')
    })
    const r = await createTeam(deps, ['developer', 'researcher', 'writer'], 'Ann')
    expect(r.failed.map((f) => f.id)).toEqual(['developer'])
    expect(r.created.map((c) => c.id)).toEqual(['researcher', 'writer'])
    expect(inputs.map((i) => i.id)).toEqual(['researcher', 'writer'])
  })

  it('TEAM_TEMPLATES labels exist in hu and en', () => {
    for (const lang of ['hu', 'en']) {
      const i18n = createI18n(lang, { react: false })
      for (const t of TEAM_TEMPLATES) {
        for (const k of [t.titleKey, t.descKey, t.toolsKey]) {
          expect(i18n.exists(k), `${lang} ${k}`).toBe(true)
          expect(i18n.t(k)).not.toBe(k)
        }
      }
    }
    expect(TEAM_TEMPLATES.map((t) => t.id)).toEqual(['developer', 'writer', 'researcher'])
  })
})
