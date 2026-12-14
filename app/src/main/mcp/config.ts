import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { APP_PORTS, DEV_PORTS } from '../../shared/coexist'

export interface McpConfig { port: number; secret: string }

/** Packaged app default; the dev build passes its own (9132) so both can run side by side. */
export const DEFAULT_MCP_PORT = APP_PORTS.mcp
/** Dev build default: it has its own userData (port + secret), so it can run beside the packaged app. */
export const DEV_MCP_PORT = DEV_PORTS.mcp

type Fsx = Pick<typeof fs, 'readFileSync' | 'writeFileSync' | 'chmodSync' | 'renameSync' | 'mkdirSync' | 'rmSync'>

const validPort = (p: unknown): p is number => typeof p === 'number' && Number.isInteger(p) && p > 0 && p < 65536
const validSecret = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)

/** Writes userData/mcp.json atomically, readable only by the user (it holds the secret). */
export function saveMcpConfig(userData: string, c: McpConfig, fsx: Fsx = fs): void {
  const file = path.join(userData, 'mcp.json')
  const tmp = `${file}.${process.pid}.tmp`
  fsx.mkdirSync(userData, { recursive: true })
  try {
    fsx.writeFileSync(tmp, JSON.stringify({ port: c.port, secret: c.secret }), { mode: 0o600 })
    fsx.renameSync(tmp, file)
  } catch (e) {
    try { fsx.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw e
  }
}

/** Loads userData/mcp.json, creating or repairing it (32 random bytes hex secret, default port) when needed. */
export function loadMcpConfig(userData: string, fsx: Fsx = fs, defaultPort: number = DEFAULT_MCP_PORT): McpConfig {
  let raw: Partial<McpConfig> = {}
  try {
    const parsed = JSON.parse(fsx.readFileSync(path.join(userData, 'mcp.json'), 'utf8'))
    if (parsed && typeof parsed === 'object') raw = parsed
  } catch { /* missing or broken: recreated below */ }
  const c: McpConfig = {
    port: validPort(raw.port) ? raw.port : defaultPort,
    secret: validSecret(raw.secret) ? raw.secret : crypto.randomBytes(32).toString('hex')
  }
  if (c.port !== raw.port || c.secret !== raw.secret) saveMcpConfig(userData, c, fsx)
  else {
    try { fsx.chmodSync(path.join(userData, 'mcp.json'), 0o600) } catch { /* best effort */ }
  }
  return c
}
