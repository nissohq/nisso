// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { BROWSER_STEP, browserStep } from './browser'

it('the step gets the pinned file of the server\'s kind, and root\'s own folder', () => {
  expect(browserStep('hermesapp', 'x64').slice(4)).toEqual([expect.stringMatching(/linux64\/chrome-linux64\.zip$/), expect.stringMatching(/^[0-9a-f]{64}$/), '/opt/hermesapp-browser', 'hermesapp'])
  expect(browserStep('hermesapp', 'arm64')[4]).toMatch(/linux-arm64/)
})

it('installs only the checked file, once per version, and a bad download leaves the old one (run with stand-in tools)', () => {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'browser-'))
  try {
    const bin = join(d, 'bin')
    fs.mkdirSync(bin)
    const log = join(d, 'log')
    const tool = (n: string, body: string) => fs.writeFileSync(join(bin, n), `#!/bin/sh\necho "${n}" >> ${log}\n${body}\n`, { mode: 0o755 })
    tool('apt-get', 'exit 0')
    tool('apt-cache', 'echo "Filename: x"')
    tool('chown', 'exit 0')
    tool('sha256sum', 'exec shasum -a 256 -c --status -')
    tool('curl', 'while [ "$1" != -o ]; do shift; done; printf "$BODY" > "$2"')
    tool('unzip', 'mkdir -p "$4/chrome-linux64"; cp "$2" "$4/chrome-linux64/chrome"')
    const dir = join(d, 'browser')
    const run = (body: string, sha: string) => {
      fs.writeFileSync(log, '')
      const r = spawnSync('/bin/sh', ['-c', BROWSER_STEP.replace('/var/tmp/', `${d}/`), 'sh', 'https://x.invalid/b.zip', sha, dir, 'proba'], { env: { PATH: `${bin}:/usr/bin:/bin`, BODY: body }, encoding: 'utf8' })
      return { code: r.status, calls: fs.readFileSync(log, 'utf8') }
    }
    const sha = (s: string) => createHash('sha256').update(s).digest('hex')
    expect(run('one', sha('one')).code).toBe(0)
    expect(fs.readFileSync(join(dir, 'chrome'), 'utf8')).toBe('one')
    expect(run('one', sha('one'))).toEqual({ code: 0, calls: '' })
    expect(run('evil', sha('two')).code).not.toBe(0)
    expect(fs.readFileSync(join(dir, 'chrome'), 'utf8')).toBe('one')
    expect(run('two', sha('two')).code).toBe(0)
    expect(fs.readFileSync(join(dir, 'chrome'), 'utf8')).toBe('two')
    expect(fs.readdirSync(d).sort()).toEqual(['bin', 'browser', 'log'])
  } finally {
    fs.rmSync(d, { recursive: true, force: true })
  }
})
