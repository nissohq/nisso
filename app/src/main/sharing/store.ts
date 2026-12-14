import fs from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { LocalizedError } from '../../shared/i18n/errors'
import { SHARE_PROFILE, type Share, type ShareRules } from '../../shared/sharing'
import { StateFile, stateFilesFrozen } from '../state-file'

const ruleShape = {
  memory: z.enum(['shared', 'read', 'own']),
  guestMcp: z.boolean(),
  folder: z.object({ path: z.string(), write: z.boolean() }).nullable(),
  terminal: z.boolean(),
  webSearch: z.boolean(),
  mcp: z.array(z.string()),
  dailyLimit: z.number()
}
export const rulesSchema: z.ZodType<ShareRules> = z.object(ruleShape)

const shareSchema: z.ZodType<Share> = z.object({
  id: z.string().min(1),
  guestId: z.string(),
  sourceProfile: z.string(),
  profile: z.string().regex(SHARE_PROFILE),
  revision: z.number().int(),
  state: z.enum(['preparing', 'ready', 'stopped', 'ending']),
  reason: z.string().nullable(),
  ...ruleShape,
  guestName: z.string().optional(),
  promptRevision: z.number().int().optional(),
  deleteProfile: z.boolean().optional()
})
/** `usedIds`: ids and profiles of ended shares. An id is never given out again: something may still run under it.
 * `lent`: every folder ever lent. What a guest left there stays, so the list never shrinks. */
const dataSchema = z.object({ version: z.literal(1), shares: z.array(shareSchema), usedIds: z.array(z.string()), lent: z.array(z.string()).optional() })
type Data = z.infer<typeof dataSchema>

/** The shares, in `<userData>/sharing.json`. A file that cannot be read is an error, never "no shares". */
export class ShareStore {
  private readonly file: StateFile

  constructor(userData: string) {
    this.file = new StateFile(join(userData, 'sharing.json'))
  }

  /** False until the first share: then nothing about sharing may happen. */
  exists(): boolean {
    return this.file.exists()
  }

  list(): Share[] {
    return this.load().shares
  }

  get(id: string): Share | null {
    return this.list().find((s) => s.id === id) ?? null
  }

  /** Adds a share, or replaces the one with its id. */
  put(share: Share): void {
    const data = this.load()
    const parsed = shareSchema.parse(share)
    const others = data.shares.filter((s) => s.id !== share.id)
    const taken = [...data.usedIds, ...others.map((s) => s.profile)]
    if (taken.includes(share.id) || taken.includes(share.profile)) throw new LocalizedError('sharing.usedId')
    const at = data.shares.findIndex((s) => s.id === share.id)
    if (parsed.folder && !data.lent?.includes(parsed.folder.path)) data.lent = [...(data.lent ?? []), parsed.folder.path]
    if (at < 0) data.shares.push(parsed)
    else data.shares[at] = parsed
    this.save(data)
  }

  /** Every folder ever lent, those of today's shares too. Throws when the file cannot be read. */
  everLent(): string[] {
    const data = this.load()
    return [...new Set([...(data.lent ?? []), ...data.shares.flatMap((s) => (s.folder ? [s.folder.path] : []))])]
  }

  remove(id: string): void {
    const data = this.load()
    const share = data.shares.find((s) => s.id === id)
    if (!share) return
    data.shares = data.shares.filter((s) => s !== share)
    // The profile usually carries the id; only a different one needs remembering too.
    data.usedIds.push(id, ...(share.profile === `share-${id}` ? [] : [share.profile]))
    this.save(data)
  }

  // Not StateFile.read: that takes a broken file for a missing one.
  private load(): Data {
    let text: string
    try {
      text = fs.readFileSync(this.file.path, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, shares: [], usedIds: [] }
      throw new LocalizedError('sharing.storeBroken')
    }
    try {
      return dataSchema.parse(JSON.parse(text))
    } catch {
      throw new LocalizedError('sharing.storeBroken')
    }
  }

  private save(data: Data): void {
    // StateFile.write drops what is written during a move, and says nothing.
    if (stateFilesFrozen()) throw new LocalizedError('sharing.moving')
    this.file.write(data, 0o600)
  }
}

/** The folders ever lent from this userData; none without a sharing.json. Throws when it cannot be read. */
export const everLentIn = (userData: string): string[] => new ShareStore(userData).everLent()
