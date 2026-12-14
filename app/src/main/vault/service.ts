import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { VaultEntry, VaultKey, VaultLoginInput, VaultSource } from '../../shared/vault'
import { LocalizedError, encodeError, errorMessage } from '../../shared/i18n/errors'
import { tMain } from '../i18n'
import { ownProfiles } from '../../shared/sharing'
import { currentEngine } from '../engine/current'

const OWN_SOURCE = 'engine vault'
const NEED_OTP = encodeError('vault.needOtp')

export interface VaultCliLike {
  list(profile?: string): Promise<VaultEntry[]>
  sources(): Promise<VaultSource[]>
  locked(profile?: string): Promise<VaultSource[]>
  remove(handle: string, profile?: string): Promise<void>
}
export type VaultAdd = (input: VaultLoginInput, profile: string) => Promise<{ handle: string }>

/** The engine's `profiles/*` directories (symlinks followed), no dot-names, no share, `default` first. */
export function listProfiles(root = join(currentEngine().home(), 'profiles')): string[] {
  try {
    const names = readdirSync(root, { withFileTypes: true })
      .filter((d) => !d.name.startsWith('.') && (d.isDirectory() || d.isSymbolicLink()))
      .map((d) => d.name)
    return ['default', ...ownProfiles(names.filter((n) => n !== 'default')).sort()]
  } catch {
    return ['default']
  }
}

const LIST_CONCURRENCY = 8

/** Like Promise.all over `items`, with at most `limit` calls running at once; results keep the input order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

const keyId = (e: Pick<VaultEntry, 'origin' | 'identifier' | 'label'>): string => `${e.origin}|${e.identifier}|${e.label}`

function identifierType(id: string): VaultLoginInput['identifierType'] {
  if (id.includes('@')) return 'email'
  if (/^\+?[\d\s()-]{6,}$/.test(id)) return 'phone'
  return 'username'
}

/** Passwords/OTP only pass through as arguments to `add`; nothing here stores or logs them. */
export function createVaultService(cli: VaultCliLike, add: VaultAdd, profiles: () => string[]) {
  async function collectKeys(): Promise<VaultKey[]> {
    const map = new Map<string, VaultKey>()
    // Each list is a login-shell `hermes` spawn (~1-2 s): read the profiles side by side, merge in profile order.
    const names = profiles()
    const lists = await mapLimit(names, LIST_CONCURRENCY, (p) => cli.list(p).catch(() => null))
    for (const [i, profile] of names.entries()) {
      const entries = lists[i]
      if (!entries) continue
      for (const en of entries) {
        const own = en.source === OWN_SOURCE
        const base = keyId(en)
        const id = own ? base : `${en.source}:${base}`
        let k = map.get(id)
        if (!k) {
          k = { id, label: en.label, origin: en.origin, identifier: en.identifier, kind: en.kind, source: en.source, profiles: [], handles: {} }
          map.set(id, k)
        }
        if (own) {
          if (!k.profiles.includes(profile)) k.profiles.push(profile)
          // The vault allows duplicates: keep every copy so remove/off can clear them all.
          ;(k.handles[profile] ??= []).push(en.handle)
        }
      }
    }
    return [...map.values()]
  }

  async function overview(): Promise<{ keys: VaultKey[]; sources: VaultSource[] }> {
    const [keys, all, locked] = await Promise.all([
      collectKeys(),
      cli.sources().catch(() => [] as VaultSource[]), // shown without external managers
      cli.locked().catch(() => null) // locked status is best effort
    ])
    const sources = locked ? [...all.filter((s) => !locked.some((l) => l.name === s.name)), ...locked] : all
    return { keys, sources }
  }

  async function editable(id: string): Promise<VaultKey> {
    const k = (await collectKeys()).find((x) => x.id === id)
    if (!k) throw new LocalizedError('vault.noSuchKey')
    if (k.source !== OWN_SOURCE || k.kind !== 'login') throw new LocalizedError('vault.notEditable')
    return k
  }
  /** VaultEntry carries no identifier type, so it is inferred from the identifier. */
  const inputFor = (k: VaultKey, password: string, otp: string | null): VaultLoginInput => ({
    label: k.label, origin: k.origin, identifier: k.identifier, identifierType: identifierType(k.identifier), password, otp: otp ?? undefined
  })

  return {
    overview,
    async addKey(input: VaultLoginInput, selected: string[]): Promise<void> {
      const targets = ['default', ...selected.filter((p) => p !== 'default')]
      for (const p of targets) await add(input, p)
    },
    async setAccess(id: string, profile: string, on: boolean, password?: string, otp?: string | null): Promise<void> {
      if (!on && profile === 'default') throw new LocalizedError('vault.mainAlways')
      if (on && !password) throw new LocalizedError('vault.needPassword')
      if (on && otp === undefined) throw new Error(NEED_OTP)
      const k = await editable(id)
      if (on) {
        if (k.handles[profile]?.length) return
        await add(inputFor(k, password as string, otp as string | null), profile)
      } else {
        for (const h of k.handles[profile] ?? []) await cli.remove(h, profile)
      }
    },
    async changePassword(id: string, password: string, otp: string | null): Promise<void> {
      if (!password) throw new LocalizedError('vault.needPasswordEdit')
      if (otp === undefined) throw new Error(NEED_OTP)
      const k = await editable(id)
      const done: string[] = []
      for (const p of k.profiles) {
        try {
          // Add first: a failed add must never leave the profile without the key.
          await add(inputFor(k, password, otp), p)
          for (const h of k.handles[p]) await cli.remove(h, p)
        } catch (err) {
          const rest = k.profiles.slice(k.profiles.indexOf(p) + 1)
          const base = { done: done.join(', ') || tMain('errors.vault.noneDone'), profile: p, reason: errorMessage(err, tMain) }
          throw rest.length ? new LocalizedError('vault.rotateAbortedRest', { ...base, rest: rest.join(', ') }) : new LocalizedError('vault.rotateAborted', base)
        }
        done.push(p)
      }
    },
    async removeKey(id: string): Promise<void> {
      const k = await editable(id)
      for (const p of k.profiles) for (const h of k.handles[p]) await cli.remove(h, p)
    }
  }
}
