import { screen, within } from '@testing-library/react'
import type { CronJob } from '../../shared/cron'
import type { ProjectsState } from '../../shared/projects'
import { pickProject } from '../projects/testApi'
import { phone } from './projects/testPhone'

vi.mock('../chat/ChatView', () => ({ ChatView: () => <div data-testid="chatview" /> }))

// The project filter of the phone's tasks and scheduled jobs, with the rules of the computer's.

const job = (id: string, name: string, profile = 'neo') =>
  ({ id, name, prompt: 'p', schedule: { kind: 'cron', expr: '0 9 * * *', display: '0 9 * * *' }, schedule_display: '0 9 * * *', enabled: true, state: 'scheduled', next_run_at: null, last_run_at: null, last_error: null, latest_execution: null, profile, profile_name: profile, is_default_profile: false }) as unknown as CronJob
const JOBS = [job('j1', 'Broken links'), job('j2', 'Backup', 'default'), job('j3', 'Old report')]
const LINKED: Partial<ProjectsState> = { jobs: { 'neo/j1': 'p_1', 'neo/j3': 'p_2' } }
const card = (id: string, title: string) => ({ id, title, status: 'todo', assignee: 'neo', comment_count: 0, latest_summary: null })

const jobsShown = () => [...document.querySelectorAll('.cs-name')].map((x) => x.textContent).sort()

describe('scheduled jobs', () => {
  test('the filter narrows to a project or to none, and the rows show their project', async () => {
    await phone('#/more/cron', LINKED, { cronJobs: vi.fn(async () => JOBS) })
    await screen.findByText('Broken links')
    expect(jobsShown()).toEqual(['Backup', 'Broken links', 'Old report'])
    expect(screen.getByText('Broken links').closest('.cs-row')).toHaveTextContent('Webshop')
    await pickProject('All projects', 'Webshop')
    expect(jobsShown()).toEqual(['Broken links'])
    await pickProject('Webshop', 'No project')
    expect(jobsShown()).toEqual(['Backup'])
  })

  test('one of which it is not known is never "no project"', async () => {
    await phone('#/more/cron', { jobs: undefined }, { cronJobs: vi.fn(async () => JOBS) })
    await screen.findByText('Broken links')
    await pickProject('All projects', 'No project')
    expect(jobsShown()).toEqual([])
    expect(screen.getByRole('alert')).toHaveTextContent('3 items')
  })

  test('a chosen project that is archived meanwhile leads back to all', async () => {
    const { push, state } = await phone('#/more/cron', LINKED, { cronJobs: vi.fn(async () => JOBS) })
    await screen.findByText('Broken links')
    await pickProject('All projects', 'Office')
    expect(jobsShown()).toEqual(['Old report'])
    await push({ projects: state().projects.map((p) => (p.id === 'p_2' ? { ...p, archived: true } : p)) })
    expect(await screen.findByRole('button', { name: 'Project: All projects' })).toBeInTheDocument()
    expect(jobsShown()).toHaveLength(3)
  })

  test('a filter that matches nothing says so', async () => {
    await phone('#/more/cron', { jobs: {} }, { cronJobs: vi.fn(async () => JOBS) })
    await screen.findByText('Broken links')
    await pickProject('All projects', 'Office')
    expect(screen.getByText('No such job.')).toBeInTheDocument()
  })

  test('with the feature off there is no filter and no tag', async () => {
    await phone('#/more/cron', { ...LINKED, enabled: false }, { cronJobs: vi.fn(async () => JOBS) })
    await screen.findByText('Broken links')
    expect(screen.queryByRole('button', { name: /^Project:/ })).toBeNull()
    expect(screen.getByText('Broken links').closest('.cs-row')).not.toHaveTextContent('Webshop')
  })
})

describe('tasks', () => {
  test('the filter narrows the phone list to a project', async () => {
    const board = vi.fn(async (slug: string) => ({ columns: [{ name: 'todo', tasks: slug === 'shop' ? [card('t1', 'Fix links')] : [card('m1', 'Buy milk')] }] }))
    await phone('#/more/kanban', { tasks: {} }, { board, onBoardChanged: () => () => {} })
    await screen.findByText('Fix links')
    await pickProject('All projects', 'Webshop')
    expect(screen.getByText('Fix links')).toBeInTheDocument()
    expect(screen.queryByText('Buy milk')).toBeNull()
    await pickProject('Webshop', 'No project')
    expect(within(document.querySelector('.m-tasks')!).getByText('Buy milk')).toBeInTheDocument()
  })
})
