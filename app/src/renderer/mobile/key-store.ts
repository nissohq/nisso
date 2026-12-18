import type { WebDevice, WebKeyStore } from './web-signer'

/** The device key in this origin's IndexedDB (spec https pairing §6.2): a `CryptoKey`, never its bytes. */
export function idbKeyStore(name = 'nisso-auth'): WebKeyStore {
  const db = (): Promise<IDBDatabase> =>
    new Promise((resolve, reject) => {
      const r = indexedDB.open(name, 1)
      r.onupgradeneeded = () => void r.result.createObjectStore('device')
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => reject(r.error)
    })
  const run = async <T>(mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const d = await db()
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = d.transaction('device', mode)
        const r = op(tx.objectStore('device'))
        tx.oncomplete = () => resolve(r.result)
        tx.onerror = () => reject(tx.error)
        tx.onabort = () => reject(tx.error)
      })
    } finally {
      d.close()
    }
  }
  return {
    get: async () => ((await run('readonly', (s) => s.get('self'))) as WebDevice | undefined) ?? null,
    put: async (d, { privateKey }) => void (await run('readwrite', (s) => s.put({ ...d, privateKey }, 'self'))),
    clear: async () => void (await run('readwrite', (s) => s.delete('self')))
  }
}
