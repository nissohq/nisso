import { readFileSync } from 'node:fs'
import { totalmem } from 'node:os'
import { dirname } from 'node:path'

const GB = 1024 ** 3
/** What the recogniser needs beside the bots (it takes 1.5-2.5 GB). */
export const MIN_FREE_BYTES = 2 * GB
/** macOS makes room by itself, so there the size of the machine decides. */
const MIN_MAC_BYTES = 8 * GB

type Read = (file: string) => string

function number(read: Read, file: string, line = /^(\d+)\s*$/): number | null {
  try {
    const m = line.exec(read(file))
    return m ? Number(m[1]) : null
  } catch {
    return null
  }
}

/** What Linux can still give: `MemAvailable`, or less where a cgroup of this process (a service's, a container's) has a limit. */
function linuxFree(read: Read): number {
  let free = (number(read, '/proc/meminfo', /^MemAvailable:\s+(\d+) kB$/m) ?? 0) * 1024
  let own = '/'
  try {
    own = /^0::(\/.*)$/m.exec(read('/proc/self/cgroup'))?.[1] ?? '/'
  } catch {
    // No cgroups: the root below has no limit either.
  }
  for (let path = own; ; path = dirname(path)) {
    const group = `/sys/fs/cgroup${path === '/' ? '' : path}`
    const max = number(read, `${group}/memory.max`)
    if (max !== null) {
      // The file cache counts as used there, though the kernel gives it up (the model itself is in it after a download).
      const cache = ['inactive_file', 'active_file'].reduce((n, k) => n + (number(read, `${group}/memory.stat`, new RegExp(`^${k} (\\d+)$`, 'm')) ?? 0), 0)
      free = Math.min(free, max - (number(read, `${group}/memory.current`) ?? 0) + cache)
    }
    if (path === '/') return free
  }
}

/** Whether the recogniser can be started on this machine now. */
export function enoughMemory(o: { platform?: string; total?: number; read?: Read } = {}): boolean {
  if ((o.platform ?? process.platform) === 'darwin') return (o.total ?? totalmem()) >= MIN_MAC_BYTES
  return linuxFree(o.read ?? ((f) => readFileSync(f, 'utf8'))) >= MIN_FREE_BYTES
}
