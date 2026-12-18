// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { enoughMemory, MIN_FREE_BYTES } from './memory'

const GB = 1024 ** 3
const meminfo = (free: number): string => `MemTotal:       16000000 kB\nMemFree:          100000 kB\nMemAvailable:   ${Math.floor(free / 1024)} kB\n`
/** A Linux machine with these files. */
const linux = (files: Record<string, string>) =>
  enoughMemory({
    platform: 'linux',
    read: (f) => {
      if (f in files) return files[f]
      throw new Error('ENOENT')
    }
  })

describe('enough memory for dictation', () => {
  it('Linux: what is available, not what is unused', () => {
    expect(linux({ '/proc/meminfo': meminfo(MIN_FREE_BYTES) })).toBe(true)
    expect(linux({ '/proc/meminfo': meminfo(MIN_FREE_BYTES - 1024) })).toBe(false)
    expect(linux({})).toBe(false)
  })

  it('Linux: the limit of its own group or of one above it counts; its file cache is free', () => {
    const at = (max: string, current: number, cache: number, group = '/system.slice') =>
      linux({
        '/proc/meminfo': meminfo(8 * GB),
        '/proc/self/cgroup': '0::/system.slice/brain.service\n',
        [`/sys/fs/cgroup${group}/memory.max`]: `${max}\n`,
        [`/sys/fs/cgroup${group}/memory.current`]: `${current}\n`,
        [`/sys/fs/cgroup${group}/memory.stat`]: `anon 1\nfile ${cache}\ninactive_file ${cache}\nactive_file 0\n`
      })
    expect(at('max', 1 * GB, 0)).toBe(true)
    expect(at(String(3 * GB), 2 * GB, 0)).toBe(false)
    expect(at(String(3 * GB), 2 * GB, 1 * GB)).toBe(true)
    expect(at(String(3 * GB), 2 * GB, 0, '/system.slice/brain.service')).toBe(false)
    // A container: its limit is at the root of what it sees.
    expect(at(String(3 * GB), 2 * GB, 0, '')).toBe(false)
  })

  it('the Mac: its whole memory, at least 8 GB', () => {
    expect(enoughMemory({ platform: 'darwin', total: 8 * GB })).toBe(true)
    expect(enoughMemory({ platform: 'darwin', total: 8 * GB - 1 })).toBe(false)
  })
})
