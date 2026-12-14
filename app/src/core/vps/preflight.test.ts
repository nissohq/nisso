// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { parsePreflight, PREFLIGHT_CMDS } from './preflight'

const GiB = 1024 ** 3
const UBUNTU = 'NAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\nID_LIKE=debian\nVERSION_CODENAME=noble\n'

describe('vps preflight', () => {
  it('preflight accepts ubuntu 24.04 x64 4GiB 40GiB', () => {
    expect(parsePreflight({ osRelease: UBUNTU, unameM: 'x86_64\n', memBytes: String(4 * GiB), diskFreeBytes: ` ${40 * GiB}\n` })).toEqual({ ok: true, arch: 'x64', problems: [] })
    expect(parsePreflight({ osRelease: 'ID=debian\nVERSION_ID="12"\n', unameM: 'aarch64', memBytes: String(8 * GiB), diskFreeBytes: String(100 * GiB) })).toEqual({ ok: true, arch: 'arm64', problems: [] })
    // A "4 GB" VPS reports a little less in MemTotal (kernel reserve).
    expect(parsePreflight({ osRelease: UBUNTU, unameM: 'x86_64', memBytes: String(Math.round(3.8 * GiB)), diskFreeBytes: String(40 * GiB) }).ok).toBe(true)
  })

  it('preflight names each problem', () => {
    const r = parsePreflight({ osRelease: 'ID=ubuntu\nVERSION_ID="22.04"\n', unameM: 'armv7l', memBytes: String(2 * GiB), diskFreeBytes: String(10 * GiB) })
    expect(r.ok).toBe(false)
    expect(r.arch).toBeNull()
    expect(r.problems.map((p) => p.code)).toEqual(['homebase.vps.os', 'homebase.vps.arch', 'homebase.vps.ram', 'homebase.vps.disk'])
    expect(r.problems[0].params).toEqual({ found: 'ubuntu 22.04' })
    expect(r.problems[1].params).toEqual({ found: 'armv7l' })
    expect(r.problems[2].params).toEqual({ found: '2.0', min: '4' })
    expect(r.problems[3].params).toEqual({ found: '10.0', min: '20' })
    expect(parsePreflight({ osRelease: 'ID=fedora\nVERSION_ID=40\n', unameM: 'x86_64', memBytes: 'x', diskFreeBytes: '' }).problems.map((p) => p.code)).toEqual([
      'homebase.vps.os',
      'homebase.vps.ram',
      'homebase.vps.disk'
    ])
    expect(parsePreflight({ osRelease: 'ID=debian\nVERSION_ID="11"\n', unameM: 'x86_64', memBytes: String(4 * GiB), diskFreeBytes: String(40 * GiB) }).ok).toBe(false)
  })

  it('names the read-only commands that feed it', () => {
    expect(PREFLIGHT_CMDS).toEqual({
      osRelease: 'cat /etc/os-release',
      unameM: 'uname -m',
      memBytes: "awk '/MemTotal/{print $2*1024}' /proc/meminfo",
      diskFreeBytes: 'df -B1 --output=avail /home | tail -1'
    })
  })
})
