// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { addHandsLine, handsLine, parseEd25519, removeHandsLine, upgradeHandsLine } from './authorized-keys'

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAvw+PHPxOq5YNfX8RsxwoCBo/shkVETSi4tTRaQC786'
const KEY2 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJpeYXMsxtlqo+rlCMcTH6dpRloKEURHVNYH9f+DobUG'
const HOME = '0b9f2c1e-4d5a-4c3b-9e8f-1a2b3c4d5e6f'
const OTHER_HOME = '7c6d5e4f-3a2b-4c1d-8e9f-0a1b2c3d4e5f'

let dir: string
let file: string
beforeEach(() => {
  dir = fs.mkdtempSync(join(os.tmpdir(), 'hands-ak-'))
  file = join(dir, 'authorized_keys')
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

const line = (publicKey = KEY, homeId = HOME): string => handsLine({ publicKey, homeId, cdpPort: 9222 })

describe('authorized_keys hands line', () => {
  it('builds the spec line', () => {
    expect(line(`${KEY} hermesapp@vps\n`)).toBe(
      `from="100.64.0.0/10,fd7a:115c:a1e0::/48",restrict,port-forwarding,permitopen="127.0.0.1:9222",permitlisten="127.0.0.1:1",command="/usr/bin/false" ${KEY} hermesapp-hands@${HOME}`
    )
  })

  it('I2: forbids reverse listeners (permitlisten names one dead port) and the parser accepts only that form', () => {
    expect(line()).toContain(',permitlisten="127.0.0.1:1",')
    const open = line().replace(',permitlisten="127.0.0.1:1"', '')
    expect(() => addHandsLine(file, open)).toThrow(/homebase\.badHandsKey/)
    expect(() => addHandsLine(file, line().replace('127.0.0.1:1"', '0.0.0.0:22"'))).toThrow(/homebase\.badHandsKey/)
  })

  it('rejects injected options', () => {
    const bad = [
      `${KEY}\ncommand="sh" ${KEY2}`,
      `${KEY} "x`,
      `command="/bin/sh" ${KEY}`,
      `no-pty ${KEY}`,
      'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7',
      `${KEY} comment trailing junk`,
      `${KEY},permitopen="*:*"`,
      'ssh-ed25519 AAAAB3NzaC1yc2EAAAADAQABAAABAQC7',
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAvw',
      ''
    ]
    for (const k of bad) expect(() => parseEd25519(k), k).toThrow(/homebase\.badHandsKey/)
    expect(() => handsLine({ publicKey: KEY, homeId: 'x y', cdpPort: 1 })).toThrow()
    expect(() => handsLine({ publicKey: KEY, homeId: HOME, cdpPort: 0 })).toThrow()
    expect(() => handsLine({ publicKey: KEY, homeId: HOME, cdpPort: 70000 })).toThrow()
    expect(parseEd25519(`  ${KEY} user@host \n`)).toBe(KEY)
  })

  it('creates the file 0600', () => {
    expect(addHandsLine(file, line())).toEqual({ changed: true })
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.readFileSync(file, 'utf8')).toBe(`${line()}\n`)
  })

  it('add is idempotent and keeps other lines', () => {
    const before = `# my keys\nssh-ed25519 AAAAmine me@laptop\n${line(KEY2, OTHER_HOME)}`
    fs.writeFileSync(file, before, { mode: 0o600 })
    expect(addHandsLine(file, line())).toEqual({ changed: true })
    expect(addHandsLine(file, line())).toEqual({ changed: false })
    const after = fs.readFileSync(file, 'utf8')
    expect(after).toBe(`${before}\n${line()}\n`)
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    // A rotated key for the same home replaces only our line.
    expect(addHandsLine(file, line(KEY2))).toEqual({ changed: true })
    expect(fs.readFileSync(file, 'utf8')).toBe(`${before}\n${line(KEY2)}\n`)
  })

  it('backs up the file before the first edit and keeps that pre-app original', () => {
    fs.writeFileSync(file, 'ssh-ed25519 AAAAmine me@laptop\n', { mode: 0o600 })
    addHandsLine(file, line())
    expect(fs.readFileSync(`${file}.hermesapp.bak`, 'utf8')).toBe('ssh-ed25519 AAAAmine me@laptop\n')
    expect(fs.statSync(`${file}.hermesapp.bak`).mode & 0o777).toBe(0o600)
    removeHandsLine(file, HOME)
    expect(fs.readFileSync(`${file}.hermesapp.bak`, 'utf8')).toBe('ssh-ed25519 AAAAmine me@laptop\n')
  })

  it('a symlinked authorized_keys stays a symlink; the edit lands in its target', () => {
    const real = join(dir, 'dotfiles-authorized_keys')
    fs.writeFileSync(real, 'ssh-ed25519 AAAAmine me@laptop\n', { mode: 0o600 })
    fs.symlinkSync(real, file)
    addHandsLine(file, line())
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(real, 'utf8')).toBe(`ssh-ed25519 AAAAmine me@laptop\n${line()}\n`)
  })

  it('refuses a line that is not ours', () => {
    expect(() => addHandsLine(file, `command="sh" ${KEY} hermesapp-hands@${HOME}`)).toThrow(/homebase\.badHandsKey/)
    expect(() => addHandsLine(file, `${line()}\n${KEY2} evil`)).toThrow(/homebase\.badHandsKey/)
    expect(fs.existsSync(file)).toBe(false)
  })

  it('revoke removes only our line', () => {
    const mine = `ssh-ed25519 AAAAmine me@laptop\n# hermesapp-hands@${HOME} mentioned in a comment\nssh-ed25519 AAAAx hermesapp-hands@${HOME}x\n`
    fs.writeFileSync(file, `${mine}${line()}\n${line(KEY2, OTHER_HOME)}\n`, { mode: 0o600 })
    expect(removeHandsLine(file, HOME)).toEqual({ changed: true })
    expect(fs.readFileSync(file, 'utf8')).toBe(`${mine}${line(KEY2, OTHER_HOME)}\n`)
    expect(removeHandsLine(file, HOME)).toEqual({ changed: false })
    expect(() => removeHandsLine(file, 'not-a-uuid')).toThrow()
  })

  it('revoke on a missing file changes nothing', () => {
    expect(removeHandsLine(file, HOME)).toEqual({ changed: false })
    expect(fs.existsSync(file)).toBe(false)
  })

  it('atomic write', () => {
    const before = 'ssh-ed25519 AAAAmine me@laptop\n'
    fs.writeFileSync(file, before, { mode: 0o600 })
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('disk full')
    })
    expect(() => addHandsLine(file, line())).toThrow('disk full')
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
    expect(fs.readdirSync(dir).filter((f) => f.includes('.tmp'))).toEqual([])
  })
})

describe('a line of 0.4.0, which allowed a shell', () => {
  const old = (homeId = HOME): string =>
    `from="100.64.0.0/10,fd7a:115c:a1e0::/48",restrict,pty,port-forwarding,permitopen="127.0.0.1:9222",permitopen="127.0.0.1:7711",permitlisten="127.0.0.1:1" ${KEY} hermesapp-hands@${homeId}`

  it('becomes the tunnel-only line; every other line stays', () => {
    fs.writeFileSync(file, `ssh-ed25519 AAAAmine me@laptop\n${old(OTHER_HOME)}\n${old()}\n`)
    expect(upgradeHandsLine(file, HOME)).toEqual({ changed: true })
    expect(fs.readFileSync(file, 'utf8')).toBe(`ssh-ed25519 AAAAmine me@laptop\n${old(OTHER_HOME)}\n${line()}\n`)
    expect(upgradeHandsLine(file, HOME)).toEqual({ changed: false })
  })

  it('no file, no line of ours or an edited one: nothing is written', () => {
    expect(upgradeHandsLine(file, HOME)).toEqual({ changed: false })
    expect(fs.existsSync(file)).toBe(false)
    const edited = `${old().replace('restrict,', 'restrict,no-pty,')}\n`
    fs.writeFileSync(file, edited)
    expect(upgradeHandsLine(file, HOME)).toEqual({ changed: false })
    expect(fs.readFileSync(file, 'utf8')).toBe(edited)
  })
})
