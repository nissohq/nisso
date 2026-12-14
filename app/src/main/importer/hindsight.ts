/** The Hindsight banks of an old install: which agent uses which, and how much they hold. Only servers on this Mac are
 * ever contacted. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ImportHindsight, ImportSource } from '../../shared/importer'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import { HindsightClient } from '../hindsight/client'

/** `own`: named in the agent's own settings. `inherited`: it has none, so it uses the main agent's bank.
 * `shared`: the second bank of the settings (`shared_bank_id`). */
export type BankUse = 'own' | 'inherited' | 'shared'

export interface SourceBank {
  apiUrl: string
  bankId: string
  /** The server is not on this Mac, or its address is none: never contacted. */
  elsewhere: boolean
  /** Those of the asked agents that use it. The first one gets its facts: an agent whose own it is, else the main one,
   * else the first that was asked for. */
  agents: { id: string; use: BankUse }[]
}

const MAIN = 'default'
const DEFAULT_URL = 'http://127.0.0.1:8888'
/** What the plugin calls the bank when its settings name none. */
const DEFAULT_BANK = 'hermes'
const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/
const COUNT_TIMEOUT_MS = 3_000

/** Anything but a sound address of this Mac is elsewhere: `http:` and a path after it would be a host named like the path. */
function isElsewhere(apiUrl: string): boolean {
  if (!URL.canParse(apiUrl)) return true
  const { protocol, hostname } = new URL(apiUrl)
  return !/^https?:$/.test(protocol) || !LOOPBACK.test(hostname)
}
const text = (v: unknown): string => (typeof v === 'string' ? v : '')

/** The servers' keys. Not in SourceBank, so that one can go to a journal, a log or the screen. */
const keys = new WeakMap<SourceBank, string>()

interface AgentBanks {
  apiUrl: string
  apiKey: string
  banks: { bankId: string; use: BankUse }[]
}

/** By the same rules as the Python helper (engine_source.py `_hindsight`), but this is what the import goes by: the first
 * settings file that is there counts, also when it is damaged; then the agent has no banks, and the scan names the
 * problem. What is not text, or empty, counts as not set. */
async function agentBanks(home: string, agent: string): Promise<AgentBanks | null> {
  if (agent.includes('/') || agent.includes('..')) return null
  for (const dir of agent === MAIN ? [home] : [join(home, 'profiles', agent), home]) {
    try {
      const c = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readFile(join(dir, 'hindsight', 'config.json'))))
      if (typeof c !== 'object' || c === null || Array.isArray(c)) return null
      const own = text(c.bank_id) || text(c.bankId) || text(c.banks?.hermes?.bankId) || DEFAULT_BANK
      const shared = text(c.shared_bank_id)
      return {
        apiUrl: (text(c.api_url) || DEFAULT_URL).replace(/\/+$/, ''),
        apiKey: text(c.api_key),
        banks: [
          { bankId: own, use: dir === home && agent !== MAIN ? 'inherited' : 'own' },
          ...(shared && shared !== own ? [{ bankId: shared, use: 'shared' as const }] : [])
        ]
      }
    } catch (e) {
      if (!['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return null
    }
  }
  return null
}

/** Every bank that one of `agents` uses, once. For an import: ask with the chosen agents, and read each bank into the
 * bot of `bank.agents[0]`. Ask again after a restart instead of keeping the answer: the server's key is not in it. */
export async function sourceBanks(s: ImportSource, agents: string[]): Promise<SourceBank[]> {
  if (s.kind !== 'hermes') return [] // OpenClaw has no such memory
  const found = new Map<string, SourceBank>()
  for (const id of agents) {
    const a = await agentBanks(s.path, id)
    for (const { bankId, use } of a?.banks ?? []) {
      const apiUrl = a!.apiUrl
      const key = `${apiUrl.replace('//localhost', '//127.0.0.1')} ${bankId}`
      const bank = found.get(key) ?? { apiUrl, bankId, elsewhere: isElsewhere(apiUrl), agents: [] }
      bank.agents.push({ id, use })
      if (a!.apiKey && !keys.has(bank)) keys.set(bank, a!.apiKey)
      found.set(key, bank)
    }
  }
  const rank = (a: SourceBank['agents'][number]) => (a.use === 'own' ? 0 : 2) + (a.id === MAIN ? 0 : 1)
  for (const bank of found.values()) bank.agents.sort((a, b) => rank(a) - rank(b))
  return [...found.values()]
}

/** A client for a bank's server, which gets its key when `bank` is the very object that `sourceBanks` gave. Throws for
 * one that is elsewhere. `timeoutMs` is for one request; without it the client's own limit holds. */
export function sourceClient(bank: SourceBank, o: { fetchFn?: typeof fetch; timeoutMs?: number; signal?: AbortSignal } = {}): HindsightClient {
  if (isElsewhere(bank.apiUrl)) throw new LocalizedError('importer.failed')
  const key = keys.get(bank)
  return new HindsightClient(
    async () => ({ apiUrl: bank.apiUrl, bankId: null }),
    (url, init) => {
      const signals = [init?.signal, o.signal, o.timeoutMs === undefined ? null : AbortSignal.timeout(o.timeoutMs)].filter((x) => !!x)
      // A redirect could lead off this Mac.
      return (o.fetchFn ?? fetch)(url, {
        ...init,
        headers: { ...(init?.headers as Record<string, string>), ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        redirect: 'error',
        signal: AbortSignal.any(signals)
      })
    }
  )
}

/** For each of `agents` what its banks hold, every bank counted once, with the first agent of `SourceBank.agents`. */
export async function countHindsight(
  s: ImportSource,
  agents: string[],
  fetchFn: typeof fetch,
  signal?: AbortSignal
): Promise<Record<string, ImportHindsight>> {
  const banks = await sourceBanks(s, agents)
  const counts = await Promise.all(banks.map((b) => (b.elsewhere ? null : countBank(b, fetchFn, signal))))
  if (signal?.aborted) throw new LocalizedError('importer.cancelled')
  const ofAgent = (id: string): ImportHindsight => {
    const used = banks.map((bank, i) => ({ bank, count: counts[i] })).filter(({ bank }) => bank.agents.some((a) => a.id === id))
    if (used.length === 0) return { state: 'none', count: 0 }
    if (used.some(({ bank }) => bank.elsewhere)) return { state: 'elsewhere', count: 0 }
    if (used.some(({ count }) => count === 'offline')) return { state: 'offline', count: 0 }
    const count = used.reduce((n, u) => n + (u.bank.agents[0].id === id && typeof u.count === 'number' ? u.count : 0), 0)
    return { state: used.some((u) => u.count === 'unreadable') ? 'unreadable' : 'ready', count }
  }
  return Object.fromEntries(agents.map((id) => [id, ofAgent(id)]))
}

/** Its world and experience facts, or why they are not known. */
async function countBank(bank: SourceBank, fetchFn: typeof fetch, signal?: AbortSignal): Promise<number | 'offline' | 'unreadable'> {
  try {
    const { byType } = await sourceClient(bank, { fetchFn, timeoutMs: COUNT_TIMEOUT_MS, signal }).stats(bank.bankId)
    return byType.world + byType.experience
  } catch (e) {
    const problem = bankProblem(e)
    return problem === 'empty' ? 0 : problem
  }
}

/** What a failed request to a bank's server means. */
export function bankProblem(e: unknown): 'empty' | 'offline' | 'unreadable' {
  const error = decodeError(e)
  const status = Number(error?.params.status ?? 0)
  // The server runs, but has no such bank: nothing was ever written to it, or it is gone.
  if (status === 404) return 'empty'
  // It refuses the request itself (a wrong key) or answers something else, or the client refuses the bank's name.
  return error?.code === 'hindsight.invalidBank' || error?.code === 'hindsight.badAnswer' || (status >= 400 && status < 500) ? 'unreadable' : 'offline'
}
