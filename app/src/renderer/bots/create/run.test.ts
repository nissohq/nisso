import type { NissoApi } from '../../../shared/ipc'
import { createRunStore, dropChannel, replaceToken, secs, startCreate } from './run'

const input = { id: 'piper', name: 'Piper' } as never
const step = (s: string) => createRunStore.get()!.steps.find((x) => x.step === s)!

async function started(adminUpdatePlatform: (...a: unknown[]) => Promise<unknown>) {
  window.nisso = { botCreate: vi.fn(async () => ({ id: 'piper', created: true, steps: [], warnings: [] })), adminUpdatePlatform: vi.fn(adminUpdatePlatform) } as unknown as NissoApi
  await startCreate(input)
  createRunStore.get()!.steps = ['profile', 'channel', 'gateway'].map((s) => ({ id: 'piper', step: s as never, status: 'pending' as const }))
  return window.nisso as unknown as { adminUpdatePlatform: ReturnType<typeof vi.fn> }
}

afterEach(() => createRunStore.clear())

test('"Replace the token" refuses a token that is not a bot token, before any write', async () => {
  const api = await started(async () => ({}))
  await replaceToken('piper', 'not-a-token')
  expect(api.adminUpdatePlatform).not.toHaveBeenCalled()
  expect(step('channel')).toMatchObject({ status: 'failed' })
  expect(step('channel').detail).toMatch(/not a Telegram bot token/)
})

test('"Continue without a channel" with a failed disable says so instead of "skipped"', async () => {
  await started(async () => Promise.reject(new Error('[http] The engine returned an error (500).')))
  await dropChannel('piper')
  expect(step('channel')).toMatchObject({ status: 'failed' })
  expect(step('channel').detail).toContain('Could not turn Telegram off: The engine returned an error (500).')
  expect(step('gateway').status).toBe('pending')
})

test('secs rounds like toFixed(1) and uses the language decimal separator', () => {
  expect(secs(150)).toBe('0.1s')
  expect(secs(1250)).toBe('1.3s')
  expect(secs(1234567)).toBe('1234.6s')
  expect(secs(undefined)).toBe('')
})
