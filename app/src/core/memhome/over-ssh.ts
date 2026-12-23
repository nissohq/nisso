import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { LocalizedError } from '../../shared/i18n/errors'
import type { SshTarget, SshTransport } from '../ssh/transport'
import { BRAIN_CLI, VPS_USER } from '../vps/units'
import type { ControlDeps } from './control'
import { remoteEnd, type MemoryEnd } from './end'

type Ssh = Pick<SshTransport, 'run' | 'push' | 'pull'>
const FILE = 'memory.dump'

const runner = (ssh: Ssh, target: () => SshTarget) => async (argv: string[], stdin?: string): Promise<string> => {
  const r = await ssh.run(target(), argv, stdin)
  if (r.code !== 0) {
    // The last plain line: Node's own warnings come before it, the usage after it.
    const reason = r.stderr.split('\n').find((l) => l.trim() && !/^\(node:|^\(Use `node/.test(l)) ?? ''
    throw new LocalizedError('homebase.remoteFailed', { code: r.code, reason: reason.slice(0, 300) })
  }
  return r.stdout
}

const lastJson = (s: string): unknown => JSON.parse(s.trim().split('\n').pop() ?? 'null') as unknown

/** The VPS's memory, asked from the Mac (`brain-cli memory call`). Arguments and passwords travel on stdin only. */
export function vpsEndOverSsh(o: { ssh: Ssh; target: () => SshTarget }): MemoryEnd {
  const run = runner(o.ssh, o.target)
  return remoteEnd(async (name, arg) => lastJson(await run([BRAIN_CLI, 'memory', 'call', name], JSON.stringify(arg))))
}

/**
 * Brings a dump over. The SSH user may not see the service's own dir (0700, the VPS user's), so the file passes through a
 * private dir of the SSH user's.
 */
export function sshCarry(o: { ssh: Ssh; target: () => SshTarget; localDir: string }): ControlDeps['carry'] {
  const run = runner(o.ssh, o.target)
  const root = (argv: string[]): string[] => (o.target().user === 'root' ? argv : ['sudo', '-n', ...argv])
  const passing = async <T>(use: (dir: string) => Promise<T>): Promise<T> => {
    const dir = `/var/tmp/nisso-memory-${randomBytes(8).toString('hex')}`
    await run(['mkdir', '-m', '0700', dir])
    try {
      return await use(dir)
    } finally {
      await run(root(['rm', '-rf', dir])).catch(() => undefined)
    }
  }
  return {
    async fileOn(side) {
      if (side === 'vps') return `${(lastJson(await run([BRAIN_CLI, 'memory', 'drop-dir'])) as { dir: string }).dir}/${FILE}`
      fs.rmSync(o.localDir, { recursive: true, force: true })
      fs.mkdirSync(o.localDir, { recursive: true, mode: 0o700 })
      return join(o.localDir, FILE)
    },
    async send(from, fromFile, _to, toFile) {
      if (from === 'mac') {
        await passing(async (dir) => {
          await o.ssh.push(o.target(), dirname(fromFile), dir)
          await run(root(['install', '-m', '0600', '-o', VPS_USER, '-g', VPS_USER, `${dir}/${basename(fromFile)}`, toFile]))
        })
      } else {
        await passing(async (dir) => {
          await run(root(['install', '-m', '0600', '-o', o.target().user, fromFile, `${dir}/${basename(toFile)}`]))
          await o.ssh.pull(o.target(), dir, dirname(toFile))
        })
      }
    },
    async clean(side, file) {
      if (side === 'mac') fs.rmSync(dirname(file), { recursive: true, force: true })
      else await run([BRAIN_CLI, 'memory', 'drop-dir'])
    }
  }
}
