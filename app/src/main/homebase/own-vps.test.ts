// @vitest-environment node
import { expect, it, vi } from 'vitest'
import type { SshTarget, SshTransport } from '../../core/ssh/transport'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import { ownVps } from './own-vps'

const T: SshTarget = { host: '203.0.113.7', user: 'root', keyFile: '/k', knownHostsFile: '/h' }
function setup(o: { separate?: boolean; code?: number; stdout?: string; stderr?: string } = {}) {
  const run = vi.fn(async (_t: SshTarget, _argv: string[], _stdin?: string) => ({ code: o.code ?? 0, stdout: o.stdout ?? '{}', stderr: o.stderr ?? '' }))
  return { run, own: ownVps({ ssh: { run } as unknown as SshTransport, target: () => T, asRoot: (_t, a) => a, separate: () => o.separate ?? true }) }
}
const code = async (p: Promise<unknown>) => decodeError(await p.catch((e) => e))?.code

it('a key goes over stdin, never into the command line', async () => {
  const { own, run } = setup()
  await own.call('key', { provider: 'anthropic', key: 'sk-secret' })
  expect(JSON.stringify(run.mock.calls[0][1])).not.toContain('sk-secret')
  expect(run.mock.calls[0][2]).toContain('sk-secret')
})

it('only the listed steps, and only on a VPS of its own', async () => {
  const a = setup()
  expect(await code(a.own.call('init'))).toBe('common.unavailableDot')
  const b = setup({ separate: false })
  expect(await code(b.own.call('state'))).toBe('homebase.ownVpsPaired')
  expect(a.run).not.toHaveBeenCalled()
  expect(b.run).not.toHaveBeenCalled()
})

it("the VPS's coded error comes through; any other words of its stay out", async () => {
  expect(await code(setup({ code: 1, stderr: new LocalizedError('onboarding.keyInvalid').message }).own.call('key'))).toBe('onboarding.keyInvalid')
  const e = await setup({ code: 1, stderr: 'boom sk-secret' }).own.call('key').then(() => new Error('no error'), (x: Error) => x)
  expect(decodeError(e)?.code).toBe('homebase.remoteFailed')
  expect(e.message).not.toContain('sk-secret')
  expect(await code(setup({ code: 255 }).own.call('state'))).toBe('homebase.edge.vpsDown')
})

it('a new owner name restarts the brain there, the same one does not', async () => {
  const a = setup({ stdout: '{"kept":false,"owner":true}' })
  await a.own.call('assistant', {})
  expect(a.run.mock.calls[1][1].join(' ')).toContain('restart hermesapp-brain')
  const b = setup({ stdout: '{"kept":false,"owner":false}' })
  await b.own.call('assistant', {})
  expect(b.run).toHaveBeenCalledTimes(1)
})
