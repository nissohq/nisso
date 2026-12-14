// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { nodeExec } from './exec'

describe('nodeExec', () => {
  it('runs a command with stdin and returns code, stdout and stderr', async () => {
    const exec = nodeExec()
    const ok = await exec('/bin/cat', [], { stdin: 'hello\nworld' })
    expect(ok).toEqual({ code: 0, stdout: 'hello\nworld', stderr: '' })
    const bad = await exec('/usr/bin/false', [])
    expect(bad.code).toBe(1)
    const err = await exec('/bin/sh', ['-c', 'echo oops >&2; exit 3'])
    expect(err).toEqual({ code: 3, stdout: '', stderr: 'oops\n' })
  })

  it('passes no shell: arguments are not interpreted', async () => {
    const r = await nodeExec()('/bin/echo', ['$HOME', '; ls'])
    expect(r.stdout).toBe('$HOME ; ls\n')
  })

  it('a missing binary resolves with code 127 instead of throwing', async () => {
    const r = await nodeExec()('/nonexistent/binary-x', [])
    expect(r.code).toBe(127)
  })

  it('kills a command that runs past timeoutMs', async () => {
    const t = Date.now()
    const r = await nodeExec()('/bin/sleep', ['5'], { timeoutMs: 100 })
    expect(r.code).not.toBe(0)
    expect(Date.now() - t).toBeLessThan(3000)
  })
})
