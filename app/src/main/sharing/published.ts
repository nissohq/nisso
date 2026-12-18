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
    down: z.boolean().optional(),
    /** Only of the phone's door, in its entry without a port (phone-access.ts): on which Mac it was turned on; */
    mac: z.string().optional(),
    /** the address that the phone knows which was paired last; */
    known: z.string().optional(),
    /** the name in the address that was live last, and since when it has been. */
    live: z.object({ name: z.string(), since: z.number() }).optional()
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
  /** `broken`: the error code of a file that cannot be read. `duringMove`: a move does not keep it from being written. */
  constructor(userData: string, file = 'sharing-published.json', private readonly o: { broken?: string; duringMove?: boolean } = {}) {
    this.file = new StateFile(join(userData, file))
  }

  load(): Published[] {
    let text: string
    try {
      text = fs.readFileSync(this.file.path, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw this.broken()
    }
    try {
      return schema.parse(JSON.parse(text)).published
    } catch {
      throw this.broken()
    }
  }

  /** The file as it is gets another name, and there is none from then on. */
  setAside(): void {
    fs.renameSync(this.file.path, `${this.file.path}.damaged-${Date.now()}`)
  }

  private broken(): LocalizedError {
    return new LocalizedError(this.o.broken ?? 'sharing.storeBroken')
  }

  save(published: Published[]): void {
    // StateFile.write drops what is written during a move, and says nothing.
    if (!this.o.duringMove && stateFilesFrozen()) throw new LocalizedError('sharing.moving')
    if (published.length === 0) this.file.remove()
    else this.file.write({ version: 1, published }, 0o600)
  }
}

/** The ports on the internet that a door has, also while it is closed: another door leaves them. None when the file cannot be
 * read: that door says so itself, and what is served is never replaced. */
export function storedFunnelPorts(store: Pick<PublishedStore, 'load'>): number[] {
  try {
    return store.load().flatMap((p) => p.funnelPort ?? [])
  } catch {
    return []
  }
}
