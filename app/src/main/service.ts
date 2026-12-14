import { execFile } from 'node:child_process'

type Exec = (file: string, args: string[], cb: (err: Error | null) => void) => unknown

// The only place where the app touches a launchd service. It never writes a plist.
export function restartDashboard(exec: Exec = execFile as unknown as Exec): Promise<void> {
  return new Promise((resolve, reject) => {
    const uid = process.getuid?.() ?? 501
    exec('launchctl', ['kickstart', '-k', `gui/${uid}/ai.hermes.dashboard`], (err) =>
      err ? reject(err) : resolve()
    )
  })
}
