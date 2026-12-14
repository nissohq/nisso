// @vitest-environment node
import { expect, it } from 'vitest'
import type { Exec } from '../../core/exec'
import { decodeError } from '../../shared/i18n/errors'
import { tempUserData } from '../engine/fixtures'
import { fingerprintOf, knownHostsFile, rememberHostKey, trustHostKey } from './host-key'
import fs from 'node:fs'

const A = Buffer.from('key-a'.repeat(8)).toString('base64')
const B = Buffer.from('key-b'.repeat(8)).toString('base64')

it('the confirmed fingerprint must match even when the server shows a key accepted earlier', async () => {
  const userData = tempUserData()
  rememberHostKey('203.0.113.7', A, { userData })
  const exec: Exec = async () => ({ code: 0, stdout: `203.0.113.7 ssh-ed25519 ${A}\n`, stderr: '' })
  const d = { userData, exec }
  const before = fs.readFileSync(knownHostsFile(userData), 'utf8')
  expect(decodeError(await trustHostKey('203.0.113.7', fingerprintOf(B), d).catch((e) => e))?.code).toBe('homebase.hostKeyChanged')
  expect(fs.readFileSync(knownHostsFile(userData), 'utf8')).toBe(before)
  expect(await trustHostKey('203.0.113.7', fingerprintOf(A), d)).toBe(A)
  expect(await trustHostKey('203.0.113.7', undefined, d)).toBe(A)
})
