import type { DeviceAlg, DeviceSigner, KeyStore, StoredDevice } from '../../shared/bridge/device-auth'

/** The phone page's device: its key is in the same record of IndexedDB. */
export interface WebDevice extends StoredDevice {
  /** `extractable: false`: page code can sign with it, never read it. */
  privateKey: CryptoKey
}

export interface WebSigner extends DeviceSigner {
  privateKey: CryptoKey
}

export type WebKeyStore = KeyStore<WebDevice, WebSigner>

type KeyPair = { privateKey: CryptoKey; publicKey: CryptoKey }

const b64url = (b: ArrayBuffer | Uint8Array): string => {
  let s = ''
  for (const x of b instanceof Uint8Array ? b : new Uint8Array(b)) s += String.fromCharCode(x)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Ed25519, or P-256 where this browser's WebCrypto has no Ed25519 (older iOS). */
async function makeDeviceKey(subtle: SubtleCrypto): Promise<{ alg: DeviceAlg; privateKey: CryptoKey; publicKey: string }> {
  let alg: DeviceAlg = 'ed25519'
  let pair: KeyPair
  try {
    pair = (await subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as unknown as KeyPair
  } catch {
    alg = 'p256'
    pair = (await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])) as unknown as KeyPair
  }
  return { alg, privateKey: pair.privateKey, publicKey: b64url(await subtle.exportKey('raw', pair.publicKey)) }
}

/** Signs with the stored device's key; to pair, with a new one each time. */
export const webSigner =
  (subtle?: SubtleCrypto) =>
  async (d: WebDevice | null): Promise<WebSigner> => {
    // Read late: only an https page has it.
    const s = subtle ?? globalThis.crypto.subtle
    const key: { alg: DeviceAlg; privateKey: CryptoKey; publicKey?: string } = d ?? (await makeDeviceKey(s))
    return {
      alg: key.alg,
      privateKey: key.privateKey,
      async publicKey() {
        if (!key.publicKey) throw new Error('The public key is only there when the key is made')
        return key.publicKey
      },
      sign: async (text) => b64url(await s.sign(key.alg === 'ed25519' ? { name: 'Ed25519' } : { name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, new TextEncoder().encode(text)))
    }
  }
