// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { tunnelUnit, tunnelUnitName } from './tunnel'

const O = {
  appId: 'hermesapp',
  user: 'hermesapp' as const,
  keyFile: '/home/hermesapp/.ssh/hands',
  macUser: 'anna',
  macHost: 'anna-mac.tail1234.ts.net',
  forwards: [
    { local: 19222, remote: 9333 },
    { local: 17711, remote: 7711 }
  ]
}

describe('hands tunnel unit', () => {
  it('tunnel unit binds loopback only', () => {
    const unit = tunnelUnit(O)
    expect(tunnelUnitName('hermesapp')).toBe('hermesapp-hands-tunnel.service')
    const exec = unit.split('\n').find((l) => l.startsWith('ExecStart='))!
    expect(exec).toBe(
      'ExecStart=/usr/bin/ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o BatchMode=yes -i /home/hermesapp/.ssh/hands ' +
        '-L 127.0.0.1:19222:127.0.0.1:9333 -L 127.0.0.1:17711:127.0.0.1:7711 anna@anna-mac.tail1234.ts.net'
    )
    const args = exec.split(' ')
    const ls = args.flatMap((a, i) => (a === '-L' ? [args[i + 1]] : []))
    expect(ls).toHaveLength(2)
    for (const l of ls) expect(l.startsWith('127.0.0.1:')).toBe(true)
    expect(unit).toContain('Restart=always')
    expect(unit).toContain('RestartSec=30')
    expect(unit).toContain('User=hermesapp')
  })

  it('refuses unsafe values', () => {
    expect(() => tunnelUnit({ ...O, macHost: 'a b' })).toThrow()
    expect(() => tunnelUnit({ ...O, macUser: '-oProxyCommand=x' })).toThrow()
    expect(() => tunnelUnit({ ...O, keyFile: 'key' })).toThrow()
    expect(() => tunnelUnit({ ...O, appId: 'x/y' })).toThrow()
    expect(() => tunnelUnit({ ...O, forwards: [] })).toThrow()
    expect(() => tunnelUnit({ ...O, forwards: [{ local: 70000, remote: 1 }] })).toThrow()
  })
})

describe('I4: the root-side tunnel installer', () => {
  // Runs the generated sh script for real, in a temp dir, with a fake systemctl that only logs.
  async function setup() {
    const { execFileSync } = await import('node:child_process')
    const fs = (await import('node:fs')).default
    const os = (await import('node:os')).default
    const { join } = await import('node:path')
    const { tunnelInstaller } = await import('./tunnel')
    const d = fs.mkdtempSync(join(os.tmpdir(), 'tunnel-installer-'))
    const unitDir = join(d, 'units')
    fs.mkdirSync(unitDir)
    const log = join(d, 'systemctl.log')
    const systemctl = join(d, 'systemctl')
    fs.writeFileSync(systemctl, `#!/bin/sh\necho "$@" >> ${log}\n`, { mode: 0o755 })
    const script = join(d, 'installer')
    fs.writeFileSync(script, tunnelInstaller('hermesapp', { unitDir, systemctl }), { mode: 0o755 })
    const run = (...args: string[]): number => {
      try {
        execFileSync('/bin/sh', [script, ...args], { stdio: 'pipe' })
        return 0
      } catch (e) {
        return (e as { status: number }).status
      }
    }
    const unit = () => fs.readFileSync(join(unitDir, 'hermesapp-hands-tunnel.service'), 'utf8')
    const exists = () => fs.existsSync(join(unitDir, 'hermesapp-hands-tunnel.service'))
    const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [])
    return { d, run, unit, exists, calls, cleanup: () => fs.rmSync(d, { recursive: true, force: true }) }
  }

  it('writes byte for byte what tunnelUnit() builds, then enables it', async () => {
    const t = await setup()
    try {
      expect(t.run('on', 'anna', 'anna-mac.tail1234.ts.net', '19222', '17711')).toBe(0)
      expect(t.unit()).toBe(
        tunnelUnit({ ...O, forwards: [{ local: 19222, remote: 19222 }, { local: 17711, remote: 17711 }] })
      )
      expect(t.calls()).toEqual(['daemon-reload', 'enable hermesapp-hands-tunnel.service', 'restart hermesapp-hands-tunnel.service'])
      expect(t.run('off')).toBe(0)
      expect(t.exists()).toBe(false)
    } finally {
      t.cleanup()
    }
  })

  it('refuses anything outside the template\'s parameters (no unit is written)', async () => {
    const t = await setup()
    try {
      const bad: string[][] = [
        ['on', 'root\nUser=root', 'h.ts.net', '19222'],
        ['on', 'anna', 'h.ts.net\nExecStartPre=/bin/sh', '19222'],
        ['on', 'anna', '-oProxyCommand=x', '19222'],
        ['on', 'anna', 'h.ts.net', '19222 -R 1:1'],
        ['on', 'anna', 'h.ts.net', '0'],
        ['on', 'anna', 'h.ts.net', '70000'],
        ['on', 'anna', 'h.ts.net'],
        ['on', '-anna', 'h.ts.net', '19222'],
        ['nope']
      ]
      for (const args of bad) expect(t.run(...args), args.join(' ')).not.toBe(0)
      expect(t.exists()).toBe(false)
    } finally {
      t.cleanup()
    }
  })
})
