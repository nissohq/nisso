import { VAULT_LOCKED, type VaultEntry, type VaultSource } from '../../shared/vault'

const KINDS = ['login', 'payment', 'address']
const dash = (s: string): string => (s === '-' ? '' : s)

/** Parses the rich table of `hermes vault list` (run with a wide COLUMNS). */
export function parseVaultTable(stdout: string): VaultEntry[] {
  const rows: string[][] = []
  for (const line of stdout.split('\n')) {
    if (!line.includes('│')) continue
    const cells = line.split('│').slice(1, -1).map((c) => c.trim())
    if (cells.length < 6) continue
    if (!cells[0] && rows.length > 0) {
      const prev = rows[rows.length - 1]
      cells.forEach((c, i) => {
        if (c) prev[i] = prev[i] ? `${prev[i]} ${c}` : c
      })
    } else if (cells[0]) rows.push(cells)
  }
  return rows.map(([handle, source, kind, label, identifier, origin]) => ({
    handle,
    source,
    kind: (KINDS.includes(kind) ? kind : 'login') as VaultEntry['kind'],
    label,
    identifier: dash(identifier),
    origin: dash(origin)
  }))
}

/** Parses `hermes vault sources`: indented "<Name>  <status>" lines. */
export function parseVaultSources(stdout: string): VaultSource[] {
  const out: VaultSource[] = parseVaultLocked(stdout)
  for (const line of stdout.split('\n')) {
    if (/ is enabled but locked/.test(line)) continue
    const m = /^\s+(\S+)\s+(\S.*)$/.exec(line)
    if (m) out.push({ name: m[1], status: m[2].trim() })
  }
  return out
}

/** "<Name> is enabled but locked — …" lines of `hermes vault list`. */
export function parseVaultLocked(stdout: string): VaultSource[] {
  const out: VaultSource[] = []
  for (const line of stdout.split('\n')) {
    const m = /^\s*(.+?) is enabled but locked/.exec(line)
    if (m) out.push({ name: m[1], status: VAULT_LOCKED })
  }
  return out
}
