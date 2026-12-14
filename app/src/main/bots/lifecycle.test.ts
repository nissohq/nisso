// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { botLifecycle } from './lifecycle'
import { fakeDeps } from './fakes.test-util'

describe('botLifecycle', () => {
  it('joins the gateway state with the app-side pause', async () => {
    const f = fakeDeps({ paused: { sage: { at: 7, jobs: ['j1'] } } })
    expect(await botLifecycle(f.deps)).toEqual([
      { name: 'default', paused: false, pausedAt: null, pausedJobs: [], gatewayRunning: true },
      { name: 'sage', paused: true, pausedAt: 7, pausedJobs: ['j1'], gatewayRunning: false },
      { name: 'vesper', paused: false, pausedAt: null, pausedJobs: [], gatewayRunning: true }
    ])
  })

  it('drops the pause of a profile that no longer exists', async () => {
    const f = fakeDeps({ paused: { sage: { at: 7, jobs: [] }, gone: { at: 1, jobs: ['x'] } } })
    await botLifecycle(f.deps)
    expect(f.prefs.get().pausedBots).toEqual({ sage: { at: 7, jobs: [] } })
  })
})
