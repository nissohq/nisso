// @vitest-environment node
import { webcrypto } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { idbKeyStore } from './key-store'
import { webSigner } from './web-signer'

afterEach(() => vi.unstubAllGlobals())

/** As much of IndexedDB as the key store uses. */
function fakeIdb(records: Map<string, unknown>): void {
  const later = <T,>(result: T) => {
    const r = { result, onsuccess: null as (() => void) | null }
    queueMicrotask(() => r.onsuccess?.())
    return r
  }
  const objectStore = () => ({ get: (k: string) => later(records.get(k)), put: (v: unknown, k: string) => later(void records.set(k, v)), delete: (k: string) => later(void records.delete(k)) })
  const transaction = () => {
    const tx = { objectStore, oncomplete: null as (() => void) | null }
    queueMicrotask(() => tx.oncomplete?.())
    return tx
  }
  vi.stubGlobal('indexedDB', { open: () => later({ transaction, close: () => undefined }) })
}

it('the record of a paired phone is as it always was, and its key signs after the page is opened again', async () => {
  const records = new Map<string, unknown>()
  fakeIdb(records)
  const signerFor = webSigner(webcrypto.subtle as unknown as SubtleCrypto)
  const signer = await signerFor(null)
  const publicKey = await signer.publicKey()
  await idbKeyStore().put({ deviceId: 'd', alg: signer.alg, kind: 'phone' }, signer)
  expect(records.get('self')).toEqual({ deviceId: 'd', alg: 'ed25519', kind: 'phone', privateKey: signer.privateKey })
  expect(signer.privateKey.extractable).toBe(false)

  const kept = await signerFor(await idbKeyStore().get())
  const sig = Buffer.from(await kept.sign('text'), 'base64url')
  const key = await webcrypto.subtle.importKey('raw', Buffer.from(publicKey, 'base64url'), { name: 'Ed25519' }, false, ['verify'])
  expect(await webcrypto.subtle.verify({ name: 'Ed25519' }, key, sig, Buffer.from('text'))).toBe(true)
  await expect(kept.publicKey()).rejects.toThrow()
})

it('each pairing gets a key of its own', async () => {
  const signerFor = webSigner(webcrypto.subtle as unknown as SubtleCrypto)
  expect(await (await signerFor(null)).publicKey()).not.toBe(await (await signerFor(null)).publicKey())
})
