import { execFileExec, type Exec } from './mobile/tailscale'

/**
 * What tells this Mac from every other, also from one that got a copy of all its files: the hardware UUID. Read once, when
 * it is first asked for, beside everything else; null while it cannot be read, and then the next one who asks tries again.
 */
export function hardwareIdReader(exec: Exec = execFileExec(5000)): () => Promise<string | null> {
  let reading: Promise<string | null> | null = null
  const read = async (): Promise<string | null> => {
    try {
      const { stdout } = await exec('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'])
      const id = /"IOPlatformUUID" = "([0-9A-Fa-f-]{36})"/.exec(stdout)?.[1]
      if (id) return id
    } catch {
      // said below: the error may hold what it printed
    }
    console.error('The hardware id of this Mac could not be read')
    return null
  }
  return () =>
    (reading ??= read().then((id) => {
      if (!id) reading = null
      return id
    }))
}
