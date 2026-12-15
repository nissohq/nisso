import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { LocalizedError } from '../../shared/i18n/errors'
import { PROJECT_PROPOSAL_TITLE, proposalItem, proposalKey, type InboxItem } from '../../shared/inbox'
import { isMoreThan, isPlainApproval, PROJECT_COLORS } from '../../shared/projects'
import type { DocsNow, ProjectDecision, ProjectInput, ProjectProposal } from '../../shared/projects'
import { tMain } from '../i18n'
import type { InboxStore } from '../inbox/store'
import type { ProjectsService } from './service'
import type { ProjectStore } from './store'

export interface ProposalsDeps {
  store: ProjectStore
  projects: Pick<ProjectsService, 'enabled' | 'create' | 'takeItem' | 'takeDoc' | 'docNow'>
  inbox: Pick<InboxStore, 'items' | 'upsertExternal' | 'resolve' | 'close'>
  now?: () => number
  newId?: () => string
}

/** What a bot may say of a project. */
export type ProposalInput = Pick<ProjectProposal, 'profile' | 'session' | 'name' | 'description' | 'items' | 'docs' | 'titles'>

const keyOf = (p: ProjectProposal): string => proposalKey(p.id)

/**
 * The projects that bots propose. Nothing exists until the owner decides: `decide` and `reject` are for the owner's own
 * calls (the window, the paired phone), and no bot's tool may get this object. Emits 'items' with a new to-do, to notify of.
 */
export class ProjectProposals extends EventEmitter {
  /** Approvals under way: a second press gets the first one's answer, unless it would be another project. */
  private readonly running = new Map<string, Promise<ProjectProposal>>()

  constructor(private readonly d: ProposalsDeps) {
    super()
    d.store.on('changed', () => this.syncInbox())
    // Also what a crash left between the two files.
    this.syncInbox()
  }

  propose(input: ProposalInput): ProjectProposal {
    if (!this.d.projects.enabled()) throw new LocalizedError('projects.off')
    const p = this.d.store.propose({
      ...input,
      id: this.d.newId?.() ?? `pp_${randomBytes(6).toString('hex')}`,
      color: this.freeColor(),
      status: 'waiting',
      at: (this.d.now ?? Date.now)()
    })
    const item = this.d.inbox.items().find((i) => i.key === keyOf(p))
    if (item) this.emit('items', [item])
    return p
  }

  /** Not async up to the first wait, so that of two presses the second always finds the first. */
  decide(id: string, d: ProjectDecision): Promise<ProjectProposal> {
    const running = this.running.get(id)
    if (running) return isPlainApproval(d) ? running : Promise.reject(new LocalizedError('projects.decided'))
    const run = d.create ? this.accept(id, d.input, d.seen) : this.reject(id)
    if (d.create) {
      this.running.set(id, run)
      const done = (): void => void this.running.delete(id)
      run.then(done, done)
    }
    return run
  }

  async reject(id: string): Promise<ProjectProposal> {
    if (!this.d.projects.enabled()) throw new LocalizedError('projects.off')
    if (this.running.has(id)) throw new LocalizedError('projects.decided')
    return this.d.store.rejectProposal(id)
  }

  /** What cannot be moved, or is another project's, does not stop the rest: it is named in `left`. */
  private async accept(id: string, input: Partial<ProjectInput> = {}, seen: DocsNow = {}): Promise<ProjectProposal> {
    const p = this.d.store.proposals().find((x) => x.id === id)
    if (!p) throw new LocalizedError('projects.proposalNotFound')
    if (p.status !== 'waiting') throw new LocalizedError('projects.decided')
    // Where the owner saw that the size is not known, it is not waited for again.
    const more = await Promise.all(p.docs.map(async (path) => !seen[path]?.unread && isMoreThan(await this.d.projects.docNow(path), seen[path])))
    if (more.includes(true)) throw new LocalizedError('projects.contentsChanged')
    let unmoved = [...p.items.map((r) => `${r.kind}:${r.key}`), ...p.docs]
    const project = await this.d.projects.create({ name: p.name, color: p.color, description: p.description, ...input }, p.profile, { proposal: id, unmoved })
    const left: string[] = []
    // Of those, what is not saved yet.
    let fresh: string[] = []
    const take = async (what: string, move: () => Promise<void>): Promise<void> => {
      try {
        await move()
      } catch (e) {
        console.error('[projects] an item of a proposal was left out', e instanceof Error ? e.message : e)
        left.push(what)
        fresh.push(what)
      }
      unmoved = unmoved.slice(1)
      try {
        this.d.store.setMoved(id, unmoved, fresh)
        fresh = []
      } catch (e) {
        console.error('[projects] a proposal could not be saved', e instanceof Error ? e.message : e)
      }
    }
    for (const ref of p.items) await take(`${ref.kind}:${ref.key}`, () => this.d.projects.takeItem(ref, project.id))
    for (const path of p.docs) await take(path, () => this.d.projects.takeDoc(project.id, path, seen[path] ?? { kind: 'file' }))
    return { ...p, status: 'created', projectId: project.id, ...(left.length ? { left } : {}) }
  }

  /** The next of the colours that no project and no waiting proposal has. */
  private freeColor(): string {
    const { store } = this.d
    const used = [...store.list(), ...store.list({ archived: true }), ...store.proposals().filter((p) => p.status === 'waiting')].map((p) => p.color)
    return PROJECT_COLORS.find((c) => !used.includes(c)) ?? PROJECT_COLORS[used.length % PROJECT_COLORS.length]
  }

  /** One to-do for each waiting proposal, and none while the projects are switched off. */
  private syncInbox(): void {
    const { inbox, store } = this.d
    try {
      const known = new Map((this.d.projects.enabled() ? store.proposals() : []).map((p) => [keyOf(p), p]))
      for (const item of inbox.items().filter((i) => i.kind === 'project')) {
        const p = known.get(item.key)
        if (!p || p.status === 'replaced' || (p.status === 'waiting' && item.closed)) inbox.resolve(item.key)
        else if (p.status !== 'waiting' && !item.closed) inbox.close(item.key, 'answered')
      }
      const there = new Map(inbox.items().map((i) => [i.key, i.who]))
      for (const [key, p] of known) if (p.status === 'waiting' && there.get(key) !== p.profile) inbox.upsertExternal(this.itemOf(key, p))
    } catch (e) {
      console.error('[projects] the proposals could not be put into the inbox', e instanceof Error ? e.message : e)
    }
  }

  private itemOf(key: string, p: ProjectProposal): InboxItem {
    return { ...proposalItem(p, tMain(PROJECT_PROPOSAL_TITLE, { lng: 'en', name: p.name })), key }
  }
}
