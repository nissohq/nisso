import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { realEngineHome } from '../engine/paths'

const FALLBACK = 'http://127.0.0.1:9119'

function buildUrl(rawHost: string, port: number): string | null {
  let h = rawHost.replace(/^\[|\]$/g, '')
  if (h === '' || h === '0.0.0.0') h = '127.0.0.1'
  else if (h === '::') h = '::1'
  if (h.includes(':')) h = `[${h}]`
  try {
    const u = new URL(`http://${h}:${port}`)
    return `http://${u.host}`
  } catch {
    return null
  }
}

/** The dashboard URL from parsed spawn-ledger entries, or null when the ledger has no usable dashboard entry. */
export function dashboardUrlFromLedger(entries: unknown): string | null {
  if (!Array.isArray(entries)) return null
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue
    const { purpose, host, port } = e as { purpose?: unknown; host?: unknown; port?: unknown }
    if (purpose !== 'dashboard') continue
    if (typeof port !== 'number' || !Number.isInteger(port) || port <= 0 || port >= 65536) continue
    const url = buildUrl(typeof host === 'string' ? host.trim() : '', port)
    if (url) return url
  }
  return null
}

export async function discoverBaseUrl(
  ledgerPath: string = join(realEngineHome(), 'spawn-ledger.json')
): Promise<string> {
  try {
    return dashboardUrlFromLedger(JSON.parse(await readFile(ledgerPath, 'utf8'))) ?? FALLBACK
  } catch {
    // missing or unreadable ledger -> fallback
    return FALLBACK
  }
}
