import type { ConnInfo, LinkState, MemoryPg } from './pg'
import type { MemoryHome } from './state'

/** What a machine says of its memory before anything is done with it. */
export interface EndInfo {
  state: MemoryHome | null
  /** Hindsight's version, and its database's; both must match on the two machines. */
  version: string
  schema: string | null
  waiting: number
  freeBytes: number
  databaseBytes: number
}

/** One machine's memory, asked the same way whether it is this Mac or the VPS over SSH. */
export interface MemoryEnd {
  info(): Promise<EndInfo>
  conn(): Promise<ConnInfo>
  /** Writes the state and resolves when the gate and Hindsight follow it; null: back to one machine. */
  apply(s: MemoryHome | null): Promise<void>
  /** The settings the replication needs, with a restart of the database when it must. */
  configure(): Promise<void>
  /** One short question to the model that does the memory's work here. */
  modelWorks(): Promise<boolean>
  publish(): Promise<void>
  exportTo(file: string): Promise<void>
  restoreFrom(file: string): Promise<void>
  makeSlot(): Promise<void>
  dropSlot(): Promise<void>
  link(): Promise<LinkState | null>
  position(): Promise<string>
  reached(lsn: string): Promise<boolean>
  subscribe(home: ConnInfo): Promise<void>
  reconnect(home: ConnInfo): Promise<void>
  subscribed(): Promise<boolean>
  applyErrors(): Promise<number>
  unsubscribe(): Promise<void>
  counts(): Promise<Record<string, number>>
  sequences(): Promise<Record<string, number>>
  raiseSequences(s: Record<string, number>): Promise<void>
  indexes(): Promise<Record<string, string>>
  addIndexes(want: Record<string, string>): Promise<number>
}

/** The parts that differ between the Mac's app and the VPS's service. */
export interface EndHost {
  info: MemoryEnd['info']
  apply: MemoryEnd['apply']
  configure: MemoryEnd['configure']
  modelWorks: MemoryEnd['modelWorks']
  /** Where the other machine's Postgres answers here (the tunnel's end). */
  peerPostgres: () => Promise<number>
}

export function memoryEnd(pg: MemoryPg, h: EndHost): MemoryEnd {
  return {
    info: h.info,
    apply: h.apply,
    configure: h.configure,
    modelWorks: h.modelWorks,
    conn: async () => pg.conn(),
    publish: pg.publish,
    exportTo: pg.exportTo,
    restoreFrom: pg.restoreFrom,
    makeSlot: pg.makeSlot,
    dropSlot: pg.dropSlot,
    link: pg.link,
    position: pg.position,
    reached: pg.reached,
    subscribe: async (home) => pg.subscribe(home, await h.peerPostgres()),
    reconnect: async (home) => pg.reconnect(home, await h.peerPostgres()),
    subscribed: pg.subscribed,
    applyErrors: pg.applyErrors,
    unsubscribe: pg.unsubscribe,
    counts: pg.counts,
    sequences: pg.sequences,
    raiseSequences: pg.raiseSequences,
    indexes: pg.indexes,
    addIndexes: pg.addIndexes
  }
}

/** The calls that may travel over SSH (`brain-cli memory call <name>`, the argument as JSON on stdin). */
export const END_CALLS = [
  'info', 'conn', 'apply', 'configure', 'modelWorks', 'publish', 'exportTo', 'restoreFrom', 'makeSlot', 'dropSlot', 'link', 'position', 'reached', 'subscribe',
  'reconnect', 'subscribed', 'applyErrors', 'unsubscribe', 'counts', 'sequences', 'raiseSequences', 'indexes', 'addIndexes'
] as const satisfies readonly (keyof MemoryEnd)[]

/** The other machine's memory over `call` (SSH): the same interface. */
export function remoteEnd(call: (name: string, arg: unknown) => Promise<unknown>): MemoryEnd {
  return Object.fromEntries(END_CALLS.map((n) => [n, (arg?: unknown) => call(n, arg ?? null)])) as unknown as MemoryEnd
}
