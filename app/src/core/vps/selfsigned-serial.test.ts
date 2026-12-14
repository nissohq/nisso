// @vitest-environment node
import { X509Certificate } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import { makeSelfSigned } from './selfsigned'

vi.mock('node:crypto', async (original) => ({ ...(await original<typeof import('node:crypto')>()), randomBytes: (n: number) => Buffer.alloc(n) }))

test('a random serial number that starts with zero still gives a valid certificate', () => {
  expect(new X509Certificate(makeSelfSigned('203.0.113.7').certPem).serialNumber).toMatch(/^40/)
})
