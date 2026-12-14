import { render, screen, waitFor, within } from '@testing-library/react'
import type { ArtifactSource } from '../../shared/admin'
import type { NissoApi } from '../../shared/ipc'
import { clearArtifactsCache, noteAuthState, useArtifacts } from './useArtifacts'

const codeLines = Array.from({ length: 16 }, (_, i) => `line ${i}`).join('\n')
const src = (id: string, title: string): ArtifactSource => ({
  session: { id, title, profile: 'default' },
  rows: [{ id: 1, role: 'assistant', content: '```ts\n' + codeLines + '\n```', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 100 }]
})

beforeEach(() => clearArtifactsCache())

function Probe({ profiles = ['default'] }: { profiles?: string[] }) {
  const { items, failed } = useArtifacts(profiles)
  if (failed) return <p>failed</p>
  if (!items) return <p>loading</p>
  return <ul>{items.map((a) => <li key={a.key}>{a.sessionTitle}:{a.createdAt}</li>)}</ul>
}

function mount(over: Record<string, unknown> = {}) {
  const api = { adminRecentArtifactsSource: vi.fn(async () => [src('s1', 'First session'), src('s2', 'Second session')]), ...over }
  window.nisso = api as unknown as NissoApi
  render(<Probe />)
  return api
}

test('loads per profile, tags each artifact with its session and message time (ms)', async () => {
  const api = mount()
  expect(screen.getByText('loading')).toBeInTheDocument()
  expect(await screen.findByText('First session:100000')).toBeInTheDocument()
  expect(screen.getByText('Second session:100000')).toBeInTheDocument()
  expect(api.adminRecentArtifactsSource).toHaveBeenCalledWith(undefined, 'default')
})

test('failure is reported', async () => {
  mount({ adminRecentArtifactsSource: vi.fn().mockRejectedValue(new Error('x')) })
  expect(await screen.findByText('failed')).toBeInTheDocument()
})

test('a missing API (old preload) counts as a failure', async () => {
  window.nisso = {} as unknown as NissoApi
  render(<Probe />)
  expect(await screen.findByText('failed')).toBeInTheDocument()
})

test('caches per profile for 60 s', async () => {
  const api = mount()
  await screen.findByText('First session:100000')
  const again = render(<Probe />)
  expect(await within(again.container).findByText('First session:100000')).toBeInTheDocument()
  expect(api.adminRecentArtifactsSource).toHaveBeenCalledTimes(1)
})

test('a null source (fallback handlers) is a failure and clears the cache', async () => {
  const api = mount()
  await screen.findByText('First session:100000')
  api.adminRecentArtifactsSource.mockResolvedValueOnce(null as never)
  clearArtifactsCache()
  const a = render(<Probe />)
  expect(await within(a.container).findByText('failed')).toBeInTheDocument()
  a.unmount()
  render(<Probe />)
  await waitFor(() => expect(api.adminRecentArtifactsSource).toHaveBeenCalledTimes(3))
})

test('sign-out clears the cache; other auth states keep it', async () => {
  const api = mount()
  await screen.findByText('First session:100000')
  noteAuthState('refreshing')
  noteAuthState('signed-in')
  const a = render(<Probe />)
  await within(a.container).findByText('First session:100000')
  expect(api.adminRecentArtifactsSource).toHaveBeenCalledTimes(1)
  a.unmount()
  noteAuthState('signed-out')
  render(<Probe />)
  await waitFor(() => expect(api.adminRecentArtifactsSource).toHaveBeenCalledTimes(2))
})

test('several bots: loaded per profile, each artifact tagged with its session bot, newest first', async () => {
  const mkSrc = (profile: string, ts: number): ArtifactSource => ({
    session: { id: 's-' + profile, title: 'T ' + profile, profile },
    rows: [{ id: 1, role: 'assistant', content: '```ts\n' + codeLines + '\n```', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: ts }]
  })
  const api = { adminRecentArtifactsSource: vi.fn(async (_l: unknown, p: string) => [mkSrc(p, p === 'a' ? 100 : 200)]) }
  window.nisso = api as unknown as NissoApi
  function Many() {
    const { items } = useArtifacts(['a', 'b'])
    return <p>{items?.map((x) => x.profile).join(',') ?? 'loading'}</p>
  }
  render(<Many />)
  expect(await screen.findByText('b,a')).toBeInTheDocument()
  expect(api.adminRecentArtifactsSource).toHaveBeenCalledWith(undefined, 'a')
  expect(api.adminRecentArtifactsSource).toHaveBeenCalledWith(undefined, 'b')
})
