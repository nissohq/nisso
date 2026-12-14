import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { EngineInfo } from '../../shared/engine'
import type { NissoApi } from '../../shared/ipc'
import { createI18n } from '../../shared/i18n'
import { I18nProvider } from '../i18n/I18nProvider'
import { EngineSection } from './EngineSection'

const info = (over: Partial<EngineInfo> = {}): EngineInfo => ({
  mode: 'external',
  status: 'running',
  detail: null,
  detailParams: {},
  version: { engine: '0.23.6', hindsight: null },
  memoryBackend: 'nisso',
  upgradeFailed: null,
  corePack: { pinned: null, installed: null },
  memoryPack: { pinned: null, installed: null, size: null },
  memoryLocalPack: { pinned: null, installed: null },
  embedder: null, hindsightData: false, localEmbedderOffered: false,
  install: { running: false, error: null },
  ...over
})

function mount(i: EngineInfo, notices = '', extra: object = {}) {
  const api = {
    engineNotices: vi.fn(async () => notices),
    engineInfo: vi.fn(async () => i),
    onEngineInfo: vi.fn(() => () => undefined),
    onEngineProgress: vi.fn(() => () => undefined),
    engineRestart: vi.fn(async () => undefined),
    engineRetry: vi.fn(async () => undefined),
    engineOpenLogs: vi.fn(async () => undefined),
    engineInstall: vi.fn(async () => undefined),
    engineUpgradeRetry: vi.fn(async () => undefined),
    ...extra
  }
  window.nisso = api as unknown as NissoApi
  render(<EngineSection />)
  return api
}

afterEach(() => {
  delete (window as unknown as { __NISSO_MOBILE__?: unknown }).__NISSO_MOBILE__
})

test('shows the version only: no engine choice, and nothing names what the engine is built on', async () => {
  mount(info({ mode: 'builtin', corePack: { pinned: 'e-1', installed: 'e-1' } }))
  expect(await screen.findByText('Engine version')).toBeInTheDocument()
  expect(screen.getByText('0.23.6')).toBeInTheDocument()
  expect(document.body.textContent).not.toMatch(/hermes/i)
  expect(screen.queryByRole('button', { name: /Switch/ })).toBeNull()
})

test('builtin mode offers restart and the log', async () => {
  const api = mount(info({ mode: 'builtin', corePack: { pinned: 'e-1', installed: 'e-1' }, version: { engine: '0.23.6', hindsight: '0.9.1' } }))
  expect(await screen.findByText('Engine version')).toBeInTheDocument()
  expect(screen.getByText('0.9.1')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Download engine' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Restart engine' }))
  await waitFor(() => expect(api.engineRestart).toHaveBeenCalled())
  fireEvent.click(screen.getByRole('button', { name: 'Open log' }))
  await waitFor(() => expect(api.engineOpenLogs).toHaveBeenCalled())
})

test('builtin missing pack offers download', async () => {
  const api = mount(info({ mode: 'builtin', status: 'missing', version: null, corePack: { pinned: 'e-1', installed: null } }))
  fireEvent.click(await screen.findByRole('button', { name: 'Download engine' }))
  await waitFor(() => expect(api.engineInstall).toHaveBeenCalledWith(['core']))
})

test('download includes memory when it is pinned and switched on', async () => {
  const api = mount(info({
    mode: 'builtin', status: 'missing', version: null, memoryBackend: 'hindsight',
    corePack: { pinned: 'e-1', installed: null }, memoryPack: { pinned: 'e-hs-1', installed: null, size: null }
  }))
  fireEvent.click(await screen.findByRole('button', { name: 'Download engine' }))
  await waitFor(() => expect(api.engineInstall).toHaveBeenCalledWith(['core', 'memory']))
})

test('degraded shows the translated detail', async () => {
  const api = mount(info({ mode: 'builtin', status: 'degraded', detail: 'engine.childDegraded', detailParams: { name: 'hindsight' }, corePack: { pinned: 'e-1', installed: 'e-1' } }))
  expect(await screen.findByText('The hindsight process stopped several times in a row, so it is no longer restarted automatically.')).toBeInTheDocument()
  // A degraded engine restarts the children that gave up.
  fireEvent.click(screen.getByRole('button', { name: 'Restart engine' }))
  await waitFor(() => expect(api.engineRetry).toHaveBeenCalled())
})

test('Licenses shows the notices text', async () => {
  const api = mount(info(), 'THIRD-PARTY NOTICES\n\nreact 19.0.0 (npm)\nLicense: MIT')
  fireEvent.click(await screen.findByRole('button', { name: 'Licences' }))
  const dialog = await screen.findByRole('dialog', { name: 'Licences' })
  expect(api.engineNotices).toHaveBeenCalled()
  await waitFor(() => expect(dialog.querySelector('pre')?.textContent).toContain('react 19.0.0 (npm)'))
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('dialog')).toBeNull()
})

test('Licenses shows the missing message when empty', async () => {
  mount(info(), '')
  fireEvent.click(await screen.findByRole('button', { name: 'Licences' }))
  expect(await screen.findByText('The licence list is not available in this build.')).toBeInTheDocument()
})

test('an active pack whose folder is missing offers the download as repair', async () => {
  const api = mount(info({ mode: 'builtin', status: 'missing', version: null, corePack: { pinned: 'e-1', installed: 'e-1' } }))
  fireEvent.click(await screen.findByRole('button', { name: 'Download engine' }))
  await waitFor(() => expect(api.engineInstall).toHaveBeenCalledWith(['core']))
})

test('a rolled-back upgrade is shown with a manual retry', async () => {
  const api = mount(info({ mode: 'builtin', corePack: { pinned: 'e-2', installed: 'e-1' }, upgradeFailed: 'e-2' }))
  expect(await screen.findByText('The engine update failed, so the previous version is running. It is not retried automatically.')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Retry the update' }))
  await waitFor(() => expect(api.engineUpgradeRetry).toHaveBeenCalled())
})

test('while an import writes, the retry says that it waits', async () => {
  const failed = info({ mode: 'builtin', corePack: { pinned: 'e-2', installed: 'e-1' }, upgradeFailed: 'e-2' })
  const state = { status: 'running', waitingFor: null, phase: 'skills', agent: null, done: 0, total: 0, result: null }
  mount(failed, '', { importState: vi.fn(async () => state), onImportState: vi.fn(() => () => undefined) })
  expect(await screen.findByText('An import is running, so the update waits until it has finished.')).toBeInTheDocument()
})

test('the phone shows the section read-only', async () => {
  ;(window as unknown as { __NISSO_MOBILE__?: unknown }).__NISSO_MOBILE__ = true
  mount(info({ mode: 'builtin', corePack: { pinned: 'e-1', installed: null } }))
  expect(await screen.findByText('Engine version')).toBeInTheDocument()
  expect(screen.queryAllByRole('button')).toEqual([])
})

describe('in English', () => {
  afterAll(() => {
    createI18n('en')
  })

  test('renders in English', async () => {
    window.nisso = {
      engineInfo: vi.fn(async () => info()),
      onEngineInfo: vi.fn(() => () => undefined)
    } as unknown as NissoApi
    render(
      <I18nProvider lang="en">
        <EngineSection />
      </I18nProvider>
    )
    expect(await screen.findByText('Engine version')).toBeInTheDocument()
  })
})

describe('Memory group (Task 26)', () => {
  const builtin = (over: Partial<EngineInfo> = {}) =>
    info({ mode: 'builtin', corePack: { pinned: 'e-1', installed: 'e-1' }, memoryLocalPack: { pinned: 'e-ml-1', installed: null }, ...over })
  const withMemoryApi = (i: EngineInfo) => {
    const api = mount(i) as ReturnType<typeof mount> & { engineSetMemory: ReturnType<typeof vi.fn>; engineDeleteHindsightData: ReturnType<typeof vi.fn> }
    Object.assign(window.nisso, {
      engineSetMemory: (api.engineSetMemory = vi.fn(async () => undefined)),
      engineDeleteHindsightData: (api.engineDeleteHindsightData = vi.fn(async () => undefined)),
      engineInstallCancel: vi.fn(async () => undefined)
    })
    return api
  }

  test('switching to Hindsight calls engineSetMemory (main installs, then restarts)', async () => {
    const api = withMemoryApi(builtin())
    const seg = await screen.findByRole('group', { name: 'Memory' })
    expect(seg).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Hindsight' }))
    await waitFor(() => expect(api.engineSetMemory).toHaveBeenCalledWith('hindsight'))
  })

  test('nisso status line shows the embedder and pending; the local embedder download when needed', async () => {
    const api = withMemoryApi(builtin({ embedder: { identity: 'none', pending: 0 }, localEmbedderOffered: true, memoryLocalPack: { pinned: 'e-ml-1', installed: null, size: 93_600_000 } }))
    expect(await screen.findByText('Text search only')).toBeInTheDocument()
    // The size comes from the lock, not the copy.
    expect(screen.getByText(/about 94 MB/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Download' }))
    await waitFor(() => expect(api.engineInstall).toHaveBeenCalledWith(['memory-local']))
  })

  test('switch away keeps Hindsight data: the delete action asks first and is hidden in Hindsight mode', async () => {
    const api = withMemoryApi(builtin({ hindsightData: true }))
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Hindsight data' }))
    expect(screen.getByRole('alertdialog', { name: 'Delete the Hindsight data?' })).toBeInTheDocument()
    expect(api.engineDeleteHindsightData).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(api.engineDeleteHindsightData).toHaveBeenCalled())
  })

  test('delete is not offered while Hindsight is the backend', async () => {
    withMemoryApi(builtin({ memoryBackend: 'hindsight', hindsightData: true, version: { engine: '0.23.6', hindsight: '0.9.1' } }))
    expect(await screen.findByText('Hindsight 0.9.1')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete Hindsight data' })).toBeNull()
  })

})
