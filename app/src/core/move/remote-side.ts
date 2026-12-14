import type { HomeState } from '../../shared/homebase'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import type { SshTarget, SshTransport } from '../ssh/transport'
import type { MoveSide, SideInfo, Transfer } from './machine'
import type { Manifest } from './manifest'

/** The other machine as a move side: every method is `<cli> move <step>` over SSH, its JSON parsed. */
export function remoteSide(t: SshTransport, target: SshTarget, cli: string, o: { timeoutMs?: () => number | undefined } = {}): MoveSide {
  const call = async <T>(...args: string[]): Promise<T> => {
    const ms = o.timeoutMs?.()
    const r = await t.run(target, [cli, 'move', ...args], undefined, ms ? { timeoutMs: ms } : undefined)
    if (r.code !== 0) {
      const d = decodeError(r.stderr)
      if (d) throw new LocalizedError(d.code, d.params)
      throw new LocalizedError('homebase.remoteFailed', { code: r.code, reason: r.stderr.trim().slice(0, 300) })
    }
    return JSON.parse(r.stdout) as T
  }
  const state = (s: HomeState) => JSON.stringify(s)
  return {
    info: () => call<SideInfo>('info'),
    scratch: async (name) => (await call<{ dir: string }>('scratch', name)).dir,
    pause: (o) => call('pause', String(o.waitMs)),
    resume: () => call('resume'),
    backup: (dir) => call<Manifest>('backup', dir),
    verifyFiles: (dir) => call<string[]>('verify-files', dir),
    restore: (dir, o) => call('restore', dir, ...(o?.overwrite ? ['--overwrite'] : [])),
    undoRestore: (dir) => call('undo-restore', dir),
    trial: () => call<Manifest['counts']>('trial'),
    stopTrial: () => call('stop-trial'),
    writePending: (s) => call('pending', state(s)),
    commitPending: () => call<HomeState>('commit'),
    discardPending: () => call('discard'),
    writeState: (s) => call('state', state(s)),
    goLive: () => call('go-live'),
    goGuest: () => call('go-guest'),
    rest: async (stamp) => (await call<{ path: string }>('rest', stamp)).path
  }
}

/**
 * Moves a backup dir between this machine and the remote one: push when the target is remote, pull when the source
 * is. The dir on the receiving side is a fresh scratch dir there.
 */
export function sshTransfer(t: SshTransport, target: SshTarget, remote: MoveSide): Transfer {
  return {
    async send(dir, o) {
      const into = await o.to.scratch(o.name)
      if (o.to === remote) await t.push(target, dir, into)
      else if (o.from === remote) await t.pull(target, dir, into)
      else throw new Error('move: one side must be the remote one')
      return into
    }
  }
}
