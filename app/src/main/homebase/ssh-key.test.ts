// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, it } from 'vitest'
import { nodeExec } from '../../core/exec'
import { ensureVpsKey, findVpsKey, publicKeyOf, VPS_KEY_NAME } from './ssh-key'

let dir: string
const exec = nodeExec()
beforeEach(() => {
  dir = join(fs.mkdtempSync(join(os.tmpdir(), 'vps-key-')), '.ssh')
})

it('makes a dedicated key once and uses it again; only the public half and the path come back', async () => {
  expect(await findVpsKey({ exec, dir })).toBeNull()
  expect(fs.existsSync(dir)).toBe(false)
  const k = await ensureVpsKey({ exec, dir })
  expect(k).toEqual({ path: join(dir, VPS_KEY_NAME), publicKey: expect.stringMatching(/^ssh-ed25519 [A-Za-z0-9+/=]+ nisso-vps$/), created: true })
  expect(fs.statSync(k.path).mode & 0o777).toBe(0o600)
  expect(fs.readFileSync(`${k.path}.pub`, 'utf8').trim()).toBe(k.publicKey)
  expect(JSON.stringify(k)).not.toContain('PRIVATE')
  const before = fs.readFileSync(k.path, 'utf8')
  expect(await ensureVpsKey({ exec, dir })).toEqual({ ...k, created: false })
  expect(fs.readFileSync(k.path, 'utf8')).toBe(before)
  // No temp dir with a key copy stays behind.
  expect(fs.readdirSync(dir).sort()).toEqual([VPS_KEY_NAME, `${VPS_KEY_NAME}.pub`])
})

it('never writes over an existing file: another name is taken', async () => {
  fs.mkdirSync(dir, { mode: 0o700 })
  const mine = join(dir, VPS_KEY_NAME)
  fs.writeFileSync(mine, 'something of the owner\n', { mode: 0o600 })
  // A lone .pub counts as taken too.
  fs.writeFileSync(join(dir, `${VPS_KEY_NAME}_2.pub`), 'other\n')
  const k = await ensureVpsKey({ exec, dir })
  expect(k.path).toBe(join(dir, `${VPS_KEY_NAME}_3`))
  expect(fs.readFileSync(mine, 'utf8')).toBe('something of the owner\n')
  expect(fs.readFileSync(join(dir, `${VPS_KEY_NAME}_2.pub`), 'utf8')).toBe('other\n')
})

it('a link is not used as the key', async () => {
  const k = await ensureVpsKey({ exec, dir })
  const link = join(dir, 'link')
  fs.symlinkSync(k.path, link)
  expect(await publicKeyOf(link, exec)).toBeNull()
})
