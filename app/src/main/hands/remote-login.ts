import net from 'node:net'
import os from 'node:os'
import { join } from 'node:path'

/**
 * Remote Login (macOS sshd) is never switched on by the app: the user does it in
 * System Settings. The app only opens that pane for them and probes 127.0.0.1:22.
 * A probe, because `systemsetup -getremotelogin` needs admin rights.
 */
export const REMOTE_LOGIN_SETTINGS_URL = 'x-apple.systempreferences:com.apple.Sharing-Settings.extension'

/** True when something accepts a TCP connection on `host:port` within `timeoutMs`. */
export function tcpConnect(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port })
    const done = (ok: boolean): void => {
      sock.destroy()
      resolve(ok)
    }
    sock.setTimeout(timeoutMs, () => done(false))
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
  })
}

/** Read-only: is the local sshd listening? */
export async function remoteLoginOn(connect: (host: string, port: number) => Promise<boolean>): Promise<boolean> {
  try {
    return await connect('127.0.0.1', 22)
  } catch {
    return false
  }
}

/**
 * The real `~/.ssh/authorized_keys`. Only the Task 13 IPC handler uses it as a default;
 * under the test runner it throws, so no test can reach the user's real file.
 */
export function defaultAuthorizedKeysPath(): string {
  if (process.env.VITEST) throw new Error('defaultAuthorizedKeysPath: never in tests')
  return join(os.homedir(), '.ssh', 'authorized_keys')
}
