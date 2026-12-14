// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import type { SshTarget, SshTransport } from '../ssh/transport'
import { remoteSide } from './remote-side'

const TARGET: SshTarget = { host: 'vps', user: 'hermesapp', keyFile: '/k', knownHostsFile: '/kh' }
const CLI = '/home/hermesapp/bin/hermesapp-brain'

function fake(reply: (argv: string[]) => { code: number; stdout: string; stderr: string }): SshTransport & { calls: string[][] } {
  const calls: string[][] = []
  return {
    calls,
    run: async (_t, argv) => {
      calls.push(argv)
      return reply(argv)
    },
    push: async () => undefined,
    pull: async () => undefined
  }
}

describe('remoteSide', () => {
  it('each method runs `cli move <step>` and parses its JSON', async () => {
    const t = fake((argv) => ({ code: 0, stdout: argv[2] === 'info' ? '{"id":"vps-1","role":"guest"}\n' : argv[2] === 'scratch' ? '{"dir":"/d/m"}\n' : 'null\n', stderr: '' }))
    const s = remoteSide(t, TARGET, CLI)
    expect(await s.info()).toEqual({ id: 'vps-1', role: 'guest' })
    expect(await s.scratch('m')).toBe('/d/m')
    const st = { homeId: 'h', generation: 2, home: 'vps-1', since: 1, peers: [] }
    await s.writePending(st)
    await s.pause({ waitMs: 600000 })
    await s.restore('/d/m', { overwrite: true })
    expect(t.calls).toEqual([
      [CLI, 'move', 'info'],
      [CLI, 'move', 'scratch', 'm'],
      [CLI, 'move', 'pending', JSON.stringify(st)],
      [CLI, 'move', 'pause', '600000'],
      [CLI, 'move', 'restore', '/d/m', '--overwrite']
    ])
  })

  it('remote side maps a failing exit to the localized error', async () => {
    const coded = remoteSide(fake(() => ({ code: 1, stdout: '', stderr: '⟦homebase.verifyMismatch⟧{"name":"skills","expected":3,"actual":2}\n' })), TARGET, CLI)
    let err: unknown
    await coded.trial().catch((e) => (err = e))
    expect(err).toBeInstanceOf(LocalizedError)
    expect(decodeError(err)).toEqual({ code: 'homebase.verifyMismatch', params: { name: 'skills', expected: 3, actual: 2 } })

    const plain = remoteSide(fake(() => ({ code: 255, stdout: '', stderr: 'ssh: connect to host vps port 22: Connection refused\n' })), TARGET, CLI)
    let err2: unknown
    await plain.info().catch((e) => (err2 = e))
    expect(decodeError(err2)).toEqual({ code: 'homebase.remoteFailed', params: { code: 255, reason: 'ssh: connect to host vps port 22: Connection refused' } })
  })
})
