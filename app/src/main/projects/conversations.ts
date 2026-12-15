import type { SessionListItem, SessionOrigin } from '../../shared/chat'
import { SessionWalk, type SessionGet } from '../session-lineage'

const split = (key: string): [string, string] => {
  const i = key.indexOf('/')
  return [key.slice(0, i), key.slice(i + 1)]
}

/**
 * Which stored ids are one conversation, and which conversation a branch was made from. Where an id comes from never
 * changes, so it is remembered once read. Keys are those of the links: `<profile>/<id>`.
 */
export class Conversations {
  /** Null: from no other. */
  private readonly origins = new Map<string, SessionOrigin | null>()
  /** The id under which the engine went on. */
  private readonly next = new Map<string, string>()

  constructor(
    private readonly get: SessionGet,
    private readonly linkState: (key: string) => string | null | undefined
  ) {}

  /** A row of the engine's list, which names every id of its conversation. */
  learnListed(s: SessionListItem): void {
    const ids = [s.id, ...(s.lineage ?? []).filter((id) => id !== s.id).reverse()]
    ids.slice(1).forEach((older, i) => this.learn(`${s.profile}/${ids[i]}`, { id: older, branch: false }))
    const { origin } = s
    // After /new in a local chat the row says where its newest part comes from, which is not what the oldest id needs.
    if (origin === 'unknown' || (origin && ids.includes(origin.id))) return
    this.learn(`${s.profile}/${ids[ids.length - 1]}`, origin ?? null)
  }

  learn(key: string, origin: SessionOrigin | null): void {
    // The list does not know that a conversation was made again (`ProjectsService.sessionRenewed`).
    if (!origin && this.origins.get(key)) return
    this.origins.set(key, origin)
    if (origin && !origin.branch) this.next.set(this.keyOf(key, origin), key)
  }

  /** Bots were renamed or deleted. */
  clear(): void {
    this.origins.clear()
    this.next.clear()
  }

  /** This id and the known older ones of the same conversation, newest first. */
  ids(key: string): string[] {
    return this.back(key, (o) => !o.branch)
  }

  /** The newest known id of the conversation. */
  newest(key: string): string {
    const seen = new Set([key])
    for (let n = this.next.get(key); n && !seen.has(n); n = this.next.get(n)) {
      seen.add(n)
      key = n
    }
    return key
  }

  /**
   * The project of a conversation as far as it is known: that of the first id with a link, back from this one, also
   * through the conversation it was branched from. Null: taken out; undefined: no link. `path`: the ids before that one.
   */
  project(key: string): { project: string | null | undefined; path: string[] } {
    const all = this.back(key, () => true)
    const at = all.findIndex((k) => this.linkState(k) !== undefined)
    return at < 0 ? { project: undefined, path: all } : { project: this.linkState(all[at]), path: all.slice(0, at) }
  }

  /** Nothing has to be read to know the project. */
  isKnown(key: string): boolean {
    const { project, path } = this.project(key)
    return project !== undefined || this.origins.has(path[path.length - 1])
  }

  /** The conversation that this one was branched from, as far as it is known. */
  branchedFrom(key: string): SessionOrigin | null {
    const base = this.back(key, () => true)[this.ids(key).length]
    return base ? { id: split(base)[1], branch: true } : null
  }

  /** Reads what `project` needs. */
  async trace(key: string): Promise<void> {
    const walk = this.walk(key)
    while (!this.isKnown(key)) {
      const { path } = this.project(key)
      const last = path[path.length - 1]
      const origin = await walk.origin(split(last)[1])
      // One that is not there yet may come. What another one was made from is there, or was deleted.
      if (origin === undefined && last === key) return
      this.learn(last, origin ?? null)
    }
  }

  /** Reads under which id the conversation goes on now. */
  async findNewest(key: string): Promise<string> {
    const newest = this.newest(key)
    const [profile, id] = split(newest)
    const chain = (await this.walk(key).newer(id)) ?? []
    chain.slice(1).forEach((older, i) => this.learn(`${profile}/${chain[i]}`, { id: older, branch: false }))
    return this.newest(newest)
  }

  /** Reads what `all` needs. */
  async readAll(key: string): Promise<void> {
    await this.findNewest(key)
    const walk = this.walk(key)
    for (;;) {
      const last = this.ids(key).pop()!
      if (this.origins.has(last)) return
      const origin = await walk.origin(split(last)[1])
      if (origin === undefined) return
      this.learn(last, origin)
    }
  }

  /** Every known id of the conversation, the branches made from it and the one it was made from left out. */
  all(key: string): string[] {
    return [...new Set([key, ...this.ids(this.newest(key))])]
  }

  private walk(key: string): SessionWalk {
    return new SessionWalk(this.get, split(key)[0])
  }

  private keyOf(sibling: string, o: SessionOrigin): string {
    return `${split(sibling)[0]}/${o.id}`
  }

  private back(key: string, follow: (o: SessionOrigin) => boolean): string[] {
    const keys = new Set([key])
    for (let o = this.origins.get(key); o && follow(o); o = this.origins.get(key)) {
      key = this.keyOf(key, o)
      if (keys.has(key)) break
      keys.add(key)
    }
    return [...keys]
  }
}
