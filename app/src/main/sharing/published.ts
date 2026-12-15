import fs from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { LocalizedError } from '../../shared/i18n/errors'
import { StateFile, stateFilesFrozen } from '../state-file'

const schema = z.object({
  version: z.literal(1),
  published: z.array(z.object({
    dnsName: z.string().nullable(), loginName: z.string().nullable(), port: z.number().int(),
    /** Under another account, and the owner knows. */
    hidden: z.boolean().optional(),
    /** Only of the public door: the port of the address on the internet. */
    funnelPort: z.number().int().optional(),
    /** It is not there now: kept as the port is a part of the address that guests have. */
    down: z.boolean().optional()
  }))
})
/** Under which name and account something of ours may be on a tailnet, and the port here that it leads to. */
export type Published = z.infer<typeof schema>['published'][number]

/**
 * `<userData>/sharing-published.json`: there from before the guests' server is first published until that was taken
 * back, so that it is taken back also after a crash. A file that cannot be read is an error, never "nothing".
 */
export class PublishedStore {
  private readonly file: StateFile

  /** The public door has a file of its own: an older app would take its record for one of the other door, and forget it. */
  constructor(userData: string, file = 'sharing-published.json') {
    this.file = new StateFile(join(userData, file))
  }

  load(): Published[] {
    let text: string
    try {
      text = fs.readFileSync(this.file.path, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw new LocalizedError('sharing.storeBroken')
    }
    try {
      return schema.parse(JSON.parse(text)).published
    } catch {
      throw new LocalizedError('sharing.storeBroken')
    }
  }

  save(published: Published[]): void {
    // StateFile.write drops what is written during a move, and says nothing.
    if (stateFilesFrozen()) throw new LocalizedError('sharing.moving')
    if (published.length === 0) this.file.remove()
    else this.file.write({ version: 1, published }, 0o600)
  }
}
