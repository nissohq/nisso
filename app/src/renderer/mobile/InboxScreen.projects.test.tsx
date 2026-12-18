import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { encodeError } from '../../shared/i18n/errors'
import type { InboxItem } from '../../shared/inbox'
import type { ProjectsState } from '../../shared/projects'
import { proposal, settle } from '../projects/testApi'
import { fullTime } from '../ui/messageTime'
import { phone } from './projects/testPhone'

vi.mock('../chat/ChatView', () => ({ ChatView: () => <div data-testid="chatview" /> }))

// A bot's proposal in the inbox on the phone: the owner's approval, as on the computer.

const PROPOSED = proposal('pp_1', 'Wholesale', { profile: 'neo', description: 'Shops that order monthly.', docs: ['offers'], docsNow: { offers: { kind: 'folder', files: 12 } } })
const ITEM: InboxItem = { key: 'project:pp_1', kind: 'project', title: 'New project: Wholesale', titleKey: 'inbox.projectProposal', titleParams: { name: 'Wholesale' }, who: 'neo', proposal: 'pp_1', at: Math.floor(Date.now() / 1000) }

async function open(hash: string, state: Partial<ProjectsState> = { proposals: [PROPOSED] }, inbox: InboxItem[] = [ITEM], extra: Record<string, unknown> = {}) {
  const listeners = new Set<(i: InboxItem[]) => void>()
  const onInbox = vi.fn((cb: (i: InboxItem[]) => void) => {
    listeners.add(cb)
    return () => void listeners.delete(cb)
  })
  const app = await phone(hash, state, { inbox: vi.fn(async () => inbox), onInbox, stuckTasks: vi.fn(async () => []), ...extra })
  return { ...app, inboxNow: (i: InboxItem[]) => act(async () => listeners.forEach((l) => l(i))) }
}

const card = () => screen.findByRole('group', { name: 'Wholesale' })

describe('a proposal in the inbox', () => {
  test('the list opens it, with the whole content and the three buttons', async () => {
    await open('#/inbox')
    await userEvent.click((await screen.findByText(/Wholesale/, { selector: '.ir-subject-text' })).closest('button')!)
    expect(window.location.hash).toBe('#/inbox/project%3App_1')
    const c = within(await card())
    expect(c.getByText('offers')).toBeInTheDocument()
    expect(c.getByText('12 files')).toBeInTheDocument()
    for (const name of ['Create', 'Edit', 'Reject']) expect(c.getByRole('button', { name })).toBeInTheDocument()
  })

  test('Create decides it with what was shown; busy while it runs, then it stays with the result', async () => {
    let done: () => void = () => {}
    const { api, push, inboxNow } = await open('#/inbox/project%3App_1')
    const decide = api.projectDecide.getMockImplementation()!
    api.projectDecide.mockImplementation((id, d) => new Promise((r) => (done = () => r(decide(id, d)))) as never)
    const c = within(await card())
    settle()
    await userEvent.click(c.getByRole('button', { name: 'Create' }))
    expect(api.projectDecide).toHaveBeenCalledWith('pp_1', { create: true, seen: { offers: { kind: 'folder', files: 12 } } })
    expect(await card()).toHaveAttribute('aria-busy', 'true')
    expect(c.getByRole('button', { name: 'Create' })).toBeDisabled()
    await act(async () => done())
    await inboxNow([])
    await push({})
    expect(await within(await card()).findByText('The project was created')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create' })).toBeNull()
    expect(window.location.hash).toBe('#/inbox/project%3App_1')
    await userEvent.click(within(await card()).getByRole('button', { name: 'Open' }))
    expect(window.location.hash).toBe('#/more/projects/of_pp_1')
  })

  test('a failure is told, and the card can be used again', async () => {
    const { api } = await open('#/inbox/project%3App_1')
    api.projectDecide.mockRejectedValueOnce(new Error('The file cannot be written.'))
    const c = within(await card())
    settle()
    await userEvent.click(c.getByRole('button', { name: 'Create' }))
    expect(await c.findByRole('alert')).toHaveTextContent('The file cannot be written.')
    expect(c.getByRole('button', { name: 'Create' })).toBeEnabled()
  })

  test('Edit opens the sheet with the proposal', async () => {
    await open('#/inbox/project%3App_1')
    settle()
    await userEvent.click(within(await card()).getByRole('button', { name: 'Edit' }))
    expect(await screen.findByRole('textbox', { name: 'Name' })).toHaveValue('Wholesale')
  })

  test('Reject calls the same decision', async () => {
    const { api } = await open('#/inbox/project%3App_1')
    settle()
    await userEvent.click(within(await card()).getByRole('button', { name: 'Reject' }))
    expect(api.projectDecide).toHaveBeenCalledWith('pp_1', { create: false })
  })
})

describe('the notification of a proposal', () => {
  test('one decided meanwhile shows how it was decided, with no buttons', async () => {
    await open('#/inbox/project%3App_1', { proposals: [{ ...PROPOSED, status: 'rejected' }] }, [])
    expect(await within(await card()).findByText('You rejected this project')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create' })).toBeNull()
    expect(screen.queryByText('Not found.')).toBeNull()
  })

  test('the item of a decided one is the same as the computer made it: its title, and its time in seconds', async () => {
    const at = Date.UTC(2026, 10, 3, 9, 30)
    await open('#/inbox/project%3App_1', { proposals: [{ ...PROPOSED, status: 'rejected', at }] }, [])
    await card()
    expect(screen.getByRole('heading', { name: 'New project: Wholesale' })).toBeInTheDocument()
    expect(document.querySelector('.th-time')).toHaveAttribute('title', fullTime(Math.floor(at / 1000)))
  })

  test('with the feature off nothing of it shows', async () => {
    await open('#/inbox/project%3App_1', { enabled: false, proposals: [{ ...PROPOSED, status: 'created', projectId: 'p_1' }] }, [])
    expect(await screen.findByText('Not found.')).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Wholesale' })).toBeNull()
  })

  test('an older computer without projects: nothing of it shows', async () => {
    const macOnly = vi.fn(() => Promise.reject(new Error(encodeError('mobile.macOnly'))))
    await open('#/inbox/project%3App_1', undefined, [ITEM], { projects: macOnly, onProjects: () => () => {} })
    await waitFor(() => expect(macOnly).toHaveBeenCalled())
    expect(await screen.findByRole('heading', { name: 'New project: Wholesale' })).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Wholesale' })).toBeNull()
  })

  test('an older computer, and the item is gone: not found, not loading for ever', async () => {
    const macOnly = vi.fn(() => Promise.reject(new Error(encodeError('mobile.macOnly'))))
    await open('#/inbox/project%3App_1', undefined, [], { projects: macOnly, onProjects: () => () => {} })
    expect(await screen.findByText('Not found.')).toBeInTheDocument()
  })
})
