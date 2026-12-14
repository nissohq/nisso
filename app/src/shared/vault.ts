export interface VaultEntry {
  handle: string
  source: string
  kind: 'login' | 'payment' | 'address'
  label: string
  identifier: string
  origin: string
}

/** `VaultSource.status` of a source that is enabled but locked (a status code, shown via `manage.vault.locked`). */
export const VAULT_LOCKED = 'zárolva' // i18n-ignore: status code kept for compatibility, never displayed

export interface VaultSource {
  name: string
  status: string
}

export interface VaultKey {
  /** `${origin}|${identifier}|${label}` */
  id: string
  label: string
  origin: string
  identifier: string
  kind: VaultEntry['kind']
  source: string
  /** 'default' first; empty for read-only external sources. */
  profiles: string[]
  /** Every own handle per profile (the vault allows duplicates). */
  handles: Record<string, string[]>
}

export interface VaultLoginInput {
  label: string
  origin: string
  identifierType: 'email' | 'username' | 'phone'
  identifier: string
  password: string
  otp?: string
}
