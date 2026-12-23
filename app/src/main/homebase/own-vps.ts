import type { SshTarget, SshTransport } from '../../core/ssh/transport'
import { BRAIN_CLI, VPS_USER } from '../../core/vps/units'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import { OWN_VPS_OPS, type OwnVpsOp } from '../../shared/own-vps'

/** A new bot and a key's check take a while; an engine that is still starting too. */
const OP_MS = 5 * 60_000

export interface OwnVps {
  call(op: unknown, arg?: unknown): Promise<unknown>
}

/**
 * The first setup of a VPS with a Nisso of its own (`brain-cli own …`, server/own-cli.ts). A key goes over the
 * connection's stdin, never into a command line, and is kept nowhere on this Mac.
 */
export function ownVps(d: { ssh: SshTransport; target: () => SshTarget; asRoot: (t: SshTarget, argv: string[]) => string[]; separate: () => boolean }): OwnVps {
  return {
    async call(op, arg) {
      if (!OWN_VPS_OPS.includes(op as OwnVpsOp)) throw new LocalizedError('common.unavailableDot')
      if (!d.separate()) throw new LocalizedError('homebase.ownVpsPaired')
      const t = d.target()
      const r = await d.ssh.run(t, [BRAIN_CLI, 'own', op as OwnVpsOp], JSON.stringify(arg ?? {}), { timeoutMs: OP_MS })
      if (r.code === 255 || r.code === 124) throw new LocalizedError('homebase.edge.vpsDown')
      if (r.code !== 0) {
        const e = decodeError(r.stderr)
        if (e) throw new LocalizedError(e.code, e.params)
        // Its own words may hold what was typed: they stay out of the message.
        throw new LocalizedError('homebase.remoteFailed', { code: r.code, reason: `own ${op as OwnVpsOp}` })
      }
      const value = JSON.parse(r.stdout) as unknown
      // The running brain read the owner's name when it started.
      if (op === 'assistant' && (value as { owner?: unknown } | null)?.owner === true) await d.ssh.run(t, d.asRoot(t, ['/usr/bin/systemctl', 'restart', `${VPS_USER}-brain`]))
      return value
    }
  }
}
