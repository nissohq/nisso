import { AdminError } from '../admin/admin'
import { appEnv } from '../app-env'

/** Every bot write (create, delete, pause, resume, gateway start, export) refuses with this in a dev build not pointed at the mock. */
export const DEV_MOCK_ONLY = 'bots.devMockOnly'

/** Dev builds (`!app.isPackaged`) write bots only when `NISSO_BASE_URL` points them at a mock. */
export function assertBotWritesAllowed(isPackaged: boolean, env: Record<string, string | undefined>): void {
  if (isPackaged) return
  if (!appEnv('BASE_URL', env)?.trim()) throw new AdminError('http', DEV_MOCK_ONLY)
}

/**
 * Second lock for dev builds: `NISSO_BASE_URL` may still name the real engine, so the server itself must say it is
 * the mock (`/api/health` version `mock-…`). Any doubt (unreachable, other version) refuses.
 */
export async function assertMockInDev(isPackaged: boolean, version: () => Promise<string>): Promise<void> {
  if (isPackaged) return
  let v = ''
  try {
    v = String((await version()) ?? '')
  } catch {
    v = ''
  }
  if (!v.startsWith('mock-')) throw new AdminError('http', DEV_MOCK_ONLY)
}

/** The default profile can be neither paused (its gateway is the multiplexer) nor deleted. */
export function assertNotDefault(name: string): string {
  const n = typeof name === 'string' ? name.trim() : ''
  if (!n || n === 'default') throw new AdminError('http', 'bots.defaultProtected')
  return n
}
