import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NissoApi } from '../../../shared/ipc'
import { SkillLearnedCard, learnedSkills } from './SkillLearnedCard'

const call = (action: string, name: string, extra: object = {}) => ({ id: `${action}-${name}`, name: 'skill_manage', args: { action, name }, result: 'ok', ...extra })

describe('learnedSkills', () => {
  it('finds create and modify calls, dedups, create wins, ignores running/failed/delete', () => {
    expect(
      learnedSkills([
        call('create', 'a'),
        call('patch', 'a'),
        call('patch', 'b'),
        call('delete', 'c'),
        call('create', 'd', { result: undefined }),
        call('create', 'e', { isError: true }),
        { id: 'x', name: 'read_file', args: { action: 'create', name: 'f' }, result: 'ok' }
      ])
    ).toEqual([
      { name: 'a', created: true },
      { name: 'b', created: false }
    ])
  })
})

it('a stored failure result gives no card; a batch gives one per skill', () => {
  expect(learnedSkills([call('create', 'a', { result: '{"success": false, "error": "x"}' })])).toEqual([])
  expect(
    learnedSkills([
      { id: '1', name: 'skill_manage', result: '{"success": true}', args: { name: 'a', operations: [{ action: 'patch' }, { action: 'create', name: 'b' }] } }
    ])
  ).toEqual([
    { name: 'a', created: false },
    { name: 'b', created: true }
  ])
})

describe('SkillLearnedCard', () => {
  let api: { skillArchive: any; skillCopy: any; skillOpen: any; botProfiles: any }
  beforeEach(() => {
    api = {
      skillArchive: vi.fn(async () => {}),
      skillCopy: vi.fn(async () => ({ copied: ['nim'], exists: [] })),
      skillOpen: vi.fn(async () => {}),
      botProfiles: vi.fn(async () => [
        { name: 'ember', displayName: 'Ember' },
        { name: 'nim', displayName: 'Nim' }
      ])
    }
    window.nisso = api as unknown as NissoApi
  })

  it('created: all three buttons, archive undoes', async () => {
    render(<SkillLearnedCard skill={{ name: 'git-flow', created: true }} profile="ember" botName="Ember" />)
    expect(screen.getByText(/Ember learned a new skill/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Share with other bots' })).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Open' }))
    expect(api.skillOpen).toHaveBeenCalledWith('ember', 'git-flow')
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(api.skillArchive).toHaveBeenCalledWith('ember', 'git-flow')
    expect(await screen.findByText(/Undone/)).toBeTruthy()
  })

  it('modified: no Undo', () => {
    render(<SkillLearnedCard skill={{ name: 'git-flow', created: false }} profile="ember" botName="Ember" />)
    expect(screen.getByText(/Ember updated a skill/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Open' })).toBeTruthy()
  })

  it('share copies to picked bots; existing target asks before overwriting', async () => {
    api.skillCopy.mockResolvedValueOnce({ copied: [], exists: ['nim'] }).mockResolvedValueOnce({ copied: ['nim'], exists: [] })
    render(<SkillLearnedCard skill={{ name: 'git-flow', created: true }} profile="ember" botName="Ember" />)
    await userEvent.click(screen.getByRole('button', { name: 'Share with other bots' }))
    await userEvent.click(await screen.findByLabelText('Nim'))
    await userEvent.click(screen.getByRole('button', { name: 'Copy' }))
    expect(api.skillCopy).toHaveBeenCalledWith('ember', 'git-flow', ['nim'], false)
    expect(await screen.findByText(/Overwrite it\?/)).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Overwrite' }))
    expect(api.skillCopy).toHaveBeenLastCalledWith('ember', 'git-flow', ['nim'], true)
    await waitFor(() => expect(screen.getByText(/Copied: Nim/)).toBeTruthy())
  })

  it('shows an error from the IPC', async () => {
    api.skillOpen.mockRejectedValueOnce(new Error('no file'))
    render(<SkillLearnedCard skill={{ name: 'x', created: false }} profile="ember" botName="Ember" />)
    await userEvent.click(screen.getByRole('button', { name: 'Open' }))
    expect(await screen.findByText(/no file/)).toBeTruthy()
  })
})
